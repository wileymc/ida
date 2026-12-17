import { describe, expect, it } from "bun:test";

const buildScript = await Bun.file("src-tauri/build.rs").text();
const tauriLib = await Bun.file("src-tauri/src/lib.rs").text();
const desktopOauth = await Bun.file("src-tauri/src/oauth.rs").text();


describe("desktop Google OAuth credential wiring", () => {
  it("keeps all confidential credentials out of desktop builds", () => {
    expect(buildScript).toContain('"DESKTOP_OAUTH2_CLIENT_ID"');
    expect(buildScript).not.toContain("dotenv");
    expect(buildScript).not.toContain("CLIENT_SECRET");
    expect(buildScript).not.toContain("GOOGLE_API_KEY");
    expect(tauriLib).not.toContain('env!("OAUTH2_CLIENT_SECRET")');
    expect(tauriLib).toContain('std::env::var("DESKTOP_OAUTH2_CLIENT_SECRET")');
    expect(desktopOauth).toContain("PkceCodeChallenge");
    expect(desktopOauth).toContain("reqwest::redirect::Policy::none()");
  });

  it("uses the same configured client secret for code exchange and refresh", () => {
    expect(desktopOauth).toContain(
      "client.set_client_secret(secret)",
    );
    expect(desktopOauth).toContain(
      'params.push(("client_secret", client_secret));',
    );
  });

  it("avoids unstable Keychain ACL prompts in ad-hoc macOS builds", () => {
    expect(buildScript).toContain('pointer("/bundle/macOS/signingIdentity")');
    expect(buildScript).toContain('"development-file".to_string()');
    expect(buildScript).toContain('"credential-store".to_string()');
    expect(desktopOauth).toContain(
      'const DEVELOPMENT_SESSION_FILE: &str = "oauth_session.development.json"',
    );
    expect(desktopOauth).toContain("Never touch Keychain from an ad-hoc build");
    expect(desktopOauth).toContain(".mode(0o600)");
  });
});
