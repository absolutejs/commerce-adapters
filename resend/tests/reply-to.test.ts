import { expect, test } from "bun:test";
import type { Resend } from "resend";
import { createResendEmailProvider } from "../src/index";

const recording = (seen: unknown[]) =>
  ({
    emails: {
      send: async (message: unknown) => {
        seen.push(message);
        return { data: { id: "email-1" }, error: null };
      },
    },
  }) as unknown as Pick<Resend, "emails">;

test("the provider sends replies to the reply-to address", async () => {
  const seen: unknown[] = [];
  const provider = createResendEmailProvider({
    apiKey: "test",
    client: recording(seen),
    from: "orders@example.com",
    replyTo: "shop@example.com",
  });
  await provider.send({ html: "Hi", subject: "Hi", to: "to@example.com" });
  expect(seen[0]).toMatchObject({ replyTo: "shop@example.com" });
});

test("without a reply-to address, none is sent", async () => {
  const seen: unknown[] = [];
  const provider = createResendEmailProvider({
    apiKey: "test",
    client: recording(seen),
    from: "orders@example.com",
  });
  await provider.send({ html: "Hi", subject: "Hi", to: "to@example.com" });
  expect(seen[0]).not.toHaveProperty("replyTo");
});
