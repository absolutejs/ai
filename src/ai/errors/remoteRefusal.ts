import { ProviderError } from "./providerError";

export const PUBLIC_MESSAGE_LENGTH = 500;

/** What the host marked as its own words for the reader, in a refusal sent
 * before any answer began. Anything unmarked stays private. */
const publicRefusal = (body: string) => {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return null;
    const { message, type, ...rest } = parsed as Record<string, unknown>;
    if (rest.public !== true || typeof message !== "string" || !message)
      return null;
    return {
      message: message.slice(0, PUBLIC_MESSAGE_LENGTH),
      type: typeof type === "string" ? type : null,
    };
  } catch {
    return null;
  }
};

/** The error for a host's refusal of a remote request, text or image. */
export const remoteRefusal = (
  provider: string,
  status: number,
  body: string,
) => {
  const refused = ProviderError.fromResponse(provider, status, body);
  const said = publicRefusal(body);
  if (!said) return refused;
  return new ProviderError({
    message: said.message,
    provider,
    retryable: refused.retryable,
    status,
    type: said.type,
  });
};
