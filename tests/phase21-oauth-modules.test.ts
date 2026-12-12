import { describe, expect, it } from "vitest";
import {
  isClientRedirectAllowed,
  isTrustedAiClientRedirect,
  normalizeOAuthResource,
  renderConsentPageHtml,
  validRedirectUri
} from "../src/gateway/oauth-helpers.js";
import { validateGoogleIdTokenClaims } from "../src/gateway/oauth-google.js";
import { parseBasicAuthCredentials } from "../src/gateway/oauth-token.js";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("Phase 21: OAuth decomposed modules", () => {
  it("validates redirect URIs, trusted AI client redirects, and consent HTML escaping", () => {
    expect(validRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(validRedirectUri("http://localhost:8787/cb")).toBe(true);
    expect(validRedirectUri("http://evil.example/cb")).toBe(false);
    expect(isTrustedAiClientRedirect("https://oauth-redirect.googleusercontent.com/r/abc")).toBe(true);
    expect(isTrustedAiClientRedirect("https://evil.example/cb")).toBe(false);
    expect(
      isClientRedirectAllowed(
        { redirectUris: [], clientSecret: "secret" },
        "nomsod-mcp",
        "https://gemini.google.com/cb"
      )
    ).toBe(true);
    expect(normalizeOAuthResource("https://hub.example/mcp///", "https://fallback")).toBe(
      "https://hub.example/mcp"
    );

    const html = renderConsentPageHtml(
      {
        clientDisplayName: "<script>alert(1)</script>",
        csrfToken: "tok",
        clientId: "cid",
        redirectUri: "https://chatgpt.com/cb",
        state: "s1",
        codeChallenge: "cc",
        scope: "mcp",
        resource: "https://hub.example/mcp"
      },
      true
    );
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("/oauth/google/start");
  });

  it("validates Google OIDC ID token claims cleanly", () => {
    const now = 2_000_000_000;
    const good = makeFakeJwt({
      iss: "https://accounts.google.com",
      aud: "client-123",
      exp: now + 300,
      nonce: "nonce-abc",
      email_verified: true,
      email: "Owner@Example.com"
    });
    expect(
      validateGoogleIdTokenClaims(good, "client-123", "nonce-abc", ["owner@example.com"], now)
    ).toEqual({ ok: true, email: "owner@example.com" });

    const badNonce = makeFakeJwt({
      iss: "https://accounts.google.com",
      aud: "client-123",
      exp: now + 300,
      nonce: "wrong",
      email_verified: true,
      email: "owner@example.com"
    });
    expect(
      validateGoogleIdTokenClaims(badNonce, "client-123", "nonce-abc", ["owner@example.com"], now)
    ).toEqual({ ok: false, reason: "nonce_mismatch" });

    const expired = makeFakeJwt({
      iss: "https://accounts.google.com",
      aud: "client-123",
      exp: now - 10,
      nonce: "nonce-abc",
      email_verified: true,
      email: "owner@example.com"
    });
    expect(
      validateGoogleIdTokenClaims(expired, "client-123", "nonce-abc", ["owner@example.com"], now)
    ).toEqual({ ok: false, reason: "expired_token" });
  });

  it("parses Basic auth credentials and rejects malformed headers", () => {
    const encoded = Buffer.from("nomsod%20id:sec%3Aret", "utf8").toString("base64");
    expect(parseBasicAuthCredentials(`Basic ${encoded}`)).toEqual({
      clientId: "nomsod id",
      clientSecret: "sec:ret"
    });
    expect(parseBasicAuthCredentials("Bearer xyz")).toBeUndefined();
    expect(parseBasicAuthCredentials(`Basic ${Buffer.from("no-colon").toString("base64")}`)).toBeUndefined();
  });
});
