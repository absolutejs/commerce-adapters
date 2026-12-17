import { createHmac, timingSafeEqual } from "node:crypto";
export const SIGNATURE_HEADER = "Webhook-Signature";
export const verifyNmiSignature = (
  rawBody: string,
  signature: string | null | undefined,
  secret: string | undefined,
) => {
  if (!secret) return { reason: "Webhook secret not configured", valid: false };
  if (!signature) return { reason: "missing signature header", valid: false };
  const match = /^t=([^,]+),s=([a-f\d]+)$/iu.exec(signature.trim());
  if (!match) return { reason: "unrecognized signature format", valid: false };
  const [, nonce, provided] = match;
  const expected = createHmac("sha256", secret)
    .update(`${nonce}.${rawBody}`)
    .digest("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const signatureBuffer = Buffer.from(provided, "hex");
  if (
    provided.length !== expected.length ||
    expectedBuffer.length !== signatureBuffer.length
  ) {
    return { reason: "signature length mismatch", valid: false };
  }
  if (!timingSafeEqual(expectedBuffer, signatureBuffer)) {
    return { reason: "signature mismatch", valid: false };
  }

  return { valid: true } as const;
};
