/**
 * /authorize：パスワードでログイン＋接続の許可を1画面で行う
 * （利用者は自分1人の想定。LOGIN_PASSWORD シークレットと照合する）
 */
import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const MAX_FAILS = 10; // 15分間にこの回数失敗したらロック
const LOCK_SECONDS = 15 * 60;

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

async function passwordMatches(input: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(input), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function page(details: ConsentDescription, handle: string, error?: string): string {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `発行元: <strong>${escape(details.clientDomain)}</strong>`
    : "このアプリは自己登録のため、名前は検証されていません。";
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AliExpress Affiliate MCP – 接続の許可</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f4;margin:0;display:grid;place-items:center;min-height:100vh;color:#1c1917}
main{background:#fff;border-radius:12px;padding:28px;max-width:420px;width:calc(100% - 32px);box-shadow:0 1px 3px #0002}
h1{font-size:1.15rem;margin:0 0 12px}p{line-height:1.6;font-size:.92rem}
.warn{background:#fef3c7;padding:8px 12px;border-radius:8px}
.err{background:#fee2e2;color:#991b1b;padding:8px 12px;border-radius:8px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;font-size:1rem;border:1px solid #d6d3d1;border-radius:8px}
.row{display:flex;gap:8px;margin-top:16px}button{flex:1;padding:10px;font-size:1rem;border-radius:8px;border:0;cursor:pointer}
.ok{background:#e62e04;color:#fff}.ng{background:#e7e5e4}
</style></head><body><main>
<h1>${name} に AliExpress Affiliate MCP への接続を許可しますか？</h1>
<p>${origin}<br>アクセス権の送信先: <strong>${escape(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? '<p class="warn">送信先はこのPC上のアプリです。自分でいま接続操作を始めた場合だけ続けてください。</p>' : ""}
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label>パスワード<br><input type="password" name="password" autocomplete="current-password" autofocus></label>
<div class="row"><button class="ok" name="decision" value="approve">許可する</button><button class="ng" name="decision" value="deny">拒否</button></div>
</form></main></body></html>`;
}

function text(msg: string, status = 400) {
  return new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function showPage(req: Request, env: AuthEnv, error?: string, status = 200) {
  const oauth = env.OAUTH_PROVIDER;
  const authReq = await oauth.parseAuthRequest(req);
  const details = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(page(details, consent.handle, error), { status, headers: consent.headers });
}

export async function handleAuthorize(req: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") return await showPage(req, env);
    if (req.method !== "POST") return text("Method Not Allowed", 405);

    if (!env.LOGIN_PASSWORD) return text("LOGIN_PASSWORD シークレットが未設定です", 500);

    const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
    const failKey = `login_fail:${ip}`;
    const fails = Number((await env.OAUTH_KV.get(failKey)) ?? 0);
    if (fails >= MAX_FAILS) return text("失敗回数が多すぎます。15分ほど待ってから再度お試しください。", 429);

    const form = await req.formData();
    const handle = String(form.get("handle") ?? "");

    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    if (!(await passwordMatches(String(form.get("password") ?? ""), env.LOGIN_PASSWORD))) {
      await env.OAUTH_KV.put(failKey, String(fails + 1), { expirationTtl: LOCK_SECONDS });
      // ハンドルは1回限りなので、失敗時は同じ認可リクエストで画面を作り直す
      await oauth.denyConsent(req, handle).catch(() => undefined);
      return await showPage(req, env, "パスワードが違います", 401);
    }

    const approved = await oauth.approveConsent(req, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: { label: "AliExpress Affiliate MCP" },
      scope: approved.request.scope,
      props: { user: "owner" },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return text(error.description ?? error.message);
    if (error instanceof CimdFetchError) return text("このアプリを確認できませんでした。");
    throw error;
  }
}
