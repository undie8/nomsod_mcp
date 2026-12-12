import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OAuthStore } from "./oauth-store.js";
import { json, normalizeOAuthResource, readBody, safeSecretEqual } from "./oauth-helpers.js";

export interface TokenEndpointContext {
  publicBase: string;
  store: OAuthStore;
}

export function parseBasicAuthCredentials(
  authHeader: string
): { clientId: string; clientSecret: string } | undefined {
  if (!authHeader.startsWith("Basic ") && !authHeader.startsWith("basic ")) {
    return undefined;
  }
  try {
    const credentials = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
    const colonIndex = credentials.indexOf(":");
    if (colonIndex === -1) return undefined;
    return {
      clientId: decodeURIComponent(credentials.slice(0, colonIndex)),
      clientSecret: decodeURIComponent(credentials.slice(colonIndex + 1))
    };
  } catch {
    return undefined;
  }
}

export async function handleTokenRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: TokenEndpointContext
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    json(res, msg.includes("too large") ? 413 : 400, { error: "invalid_request" });
    return true;
  }
  let params: URLSearchParams;
  try {
    if ((req.headers["content-type"] || "").includes("application/json")) {
      const parsed = JSON.parse(raw);
      params = new URLSearchParams(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
    } else {
      params = new URLSearchParams(raw);
    }
  } catch {
    json(res, 400, { error: "invalid_request" });
    return true;
  }

  const grantType = params.get("grant_type") || "";
  let clientId = params.get("client_id") || "";
  let clientSecret = params.get("client_secret") || "";

  const basic = parseBasicAuthCredentials(req.headers.authorization || "");
  if (basic) {
    clientId = basic.clientId;
    clientSecret = basic.clientSecret;
  }

  const client = await ctx.store.getClient(clientId);
  if (client?.clientSecret) {
    if (!clientSecret || !safeSecretEqual(clientSecret, client.clientSecret)) {
      console.warn("[oauth] token rejected: invalid_client_secret", { clientId, grantType });
      json(res, 401, { error: "invalid_client", error_description: "Invalid client credentials" });
      return true;
    }
  }

  const resource = normalizeOAuthResource(params.get("resource"), `${ctx.publicBase}/mcp`);
  if (resource !== `${ctx.publicBase}/mcp`) {
    json(res, 400, { error: "invalid_target" });
    return true;
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.get("refresh_token") || "";
    const tokenClientId = await ctx.store.peekRefreshTokenClientId(refreshToken);
    const tokenClient = tokenClientId ? await ctx.store.getClient(tokenClientId) : undefined;
    if (tokenClient?.clientSecret) {
      if (
        !clientId ||
        clientId !== tokenClient.clientId ||
        !clientSecret ||
        !safeSecretEqual(clientSecret, tokenClient.clientSecret)
      ) {
        console.warn("[oauth] refresh_token rejected: invalid_client_secret", {
          clientId: clientId || "(omitted)",
          grantType
        });
        json(res, 401, { error: "invalid_client", error_description: "Invalid client credentials" });
        return true;
      }
    }
    const rotated = await ctx.store.rotateRefreshToken(refreshToken, clientId || undefined, resource);
    if (!rotated) {
      json(res, 400, { error: "invalid_grant" });
      return true;
    }
    json(res, 200, {
      access_token: rotated.accessToken,
      token_type: "Bearer",
      expires_in: rotated.expiresIn,
      refresh_token: rotated.refreshToken,
      scope: rotated.scope
    });
    return true;
  }

  if (grantType !== "authorization_code") {
    json(res, 400, { error: "unsupported_grant_type" });
    return true;
  }

  const code = params.get("code") || "";
  const redirectUri = params.get("redirect_uri") || "";
  const verifier = params.get("code_verifier") || "";
  let validationError: string | undefined;
  const record = await ctx.store.consumeAuthorizationCode(code, candidate => {
    if (
      candidate.clientId !== clientId ||
      candidate.redirectUri !== redirectUri ||
      candidate.resource !== resource
    ) {
      return false;
    }
    if (candidate.codeChallenge) {
      if (!verifier) {
        validationError = "code_verifier required";
        return false;
      }
      const expected = createHash("sha256").update(verifier).digest("base64url");
      if (!safeSecretEqual(expected, candidate.codeChallenge)) {
        validationError = "PKCE verification failed";
        return false;
      }
    } else if (!client?.clientSecret) {
      return false;
    }
    return true;
  });
  if (!record) {
    json(res, 400, {
      error: "invalid_grant",
      ...(validationError ? { error_description: validationError } : {})
    });
    return true;
  }

  const tokens = await ctx.store.issueTokens(record.clientId, record.scope, record.resource, record.email);
  json(res, 200, {
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: tokens.expiresIn,
    refresh_token: tokens.refreshToken,
    scope: record.scope
  });
  return true;
}
