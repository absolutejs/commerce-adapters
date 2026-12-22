import type { EmailMessage, EmailProvider } from "@absolutejs/commerce";
import { watchCommerceProvider } from "@absolutejs/commerce/health";
import { Resend } from "resend";
import { resendFailure } from "./failure";

export type ResendConfig = {
  apiKey: string;
  /** Verified-domain sender, e.g. "The Embroidery Place <hi@shop.com>". */
  from: string;
  /** Where a customer's reply goes when the sender cannot receive mail,
   *  e.g. the shop's own inbox. */
  replyTo?: string | string[];
  /** Route provider failures into the host's safe error tracker. */
  onError?: (error: unknown) => void;
  /** Use this client instead of one built from `apiKey` (tests). */
  client?: Pick<Resend, "emails">;
};

/* Commerce's marker for a provider it already records, so an app that wraps
 * this one in watchCommerceProvider doesn't record a swallowed failure as a
 * success. */
const WATCHED = Symbol.for("@absolutejs/commerce/watched");

/**
 * Build an `EmailProvider` backed by Resend. Sends are best-effort: failures are
 * reported, never thrown, so a flaky mail provider can't break fulfilment. Each
 * failure is still recorded for `@absolutejs/commerce/health`
 * (`commerce_email`), with what it means: a refused key, a used-up quota,
 * rate limiting, an outage or a rejected message.
 */
export const createResendEmailProvider = (
  config: ResendConfig,
): EmailProvider => {
  const resend = config.client ?? new Resend(config.apiKey);
  const reportError =
    config.onError ??
    ((error: unknown) => {
      console.error(
        "Commerce Resend email delivery failed",
        error instanceof Error ? error.message : "",
      );
    });
  const recorded = watchCommerceProvider("email", {
    name: "resend",
    async send({ to, subject, html }: EmailMessage) {
      const answer = await resend.emails
        .send({
          from: config.from,
          html,
          subject,
          to,
          ...(config.replyTo ? { replyTo: config.replyTo } : {}),
        })
        .catch((error: unknown) => {
          throw resendFailure(error);
        });
      if (answer.error) throw resendFailure(answer.error);
    },
  });

  const provider: EmailProvider = {
    name: "resend",
    async send(message: EmailMessage) {
      if (!message.to) return;
      try {
        await recorded.send(message);
      } catch (error) {
        reportError(error);
      }
    },
  };
  Object.defineProperty(provider, WATCHED, { value: true });
  return provider;
};

export * from "./failure";
export * from "./strict";
