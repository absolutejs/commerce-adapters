import { Resend } from "resend";
import { ResendSendError, resendFailure } from "./failure";

export type ResendStrictMessage = {
  to: string;
  subject: string;
  html: string;
  idempotencyKey: string;
};
/** Durable outboxes must observe failures and reuse the same key within
 *  Resend's 24-hour window. Failures are `ResendSendError`s that keep Resend's
 *  code and status and say what they mean (`commerceFailure`). */
export const createStrictResendSender = (config: {
  apiKey: string;
  from: string;
  /** Where a customer's reply goes when the sender cannot receive mail. */
  replyTo?: string | string[];
  client?: Pick<Resend, "emails">;
}) => {
  const client = config.client ?? new Resend(config.apiKey);
  return async (message: ResendStrictMessage): Promise<{ id: string }> => {
    if (!message.to || !message.idempotencyKey)
      throw new Error("Recipient and idempotency key are required");
    const answer = await client.emails
      .send(
        {
          from: config.from,
          to: message.to,
          subject: message.subject,
          html: message.html,
          ...(config.replyTo ? { replyTo: config.replyTo } : {}),
        },
        { idempotencyKey: message.idempotencyKey },
      )
      .catch((error: unknown) => {
        throw resendFailure(error);
      });
    if (answer.error) throw resendFailure(answer.error);
    if (!answer.data?.id)
      throw new ResendSendError(
        "Resend answered without an email id, so delivery acceptance is unconfirmed",
        { failure: "invalid" },
      );
    return { id: answer.data.id };
  };
};
