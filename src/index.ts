/**
 * AliExpress Affiliate MCP（Cloudflare Worker）
 *
 *   /mcp              … MCPエンドポイント（Streamable HTTP、OAuthのアクセストークン必須）
 *   /authorize        … ログイン＋接続許可画面（パスワード）
 *   /oauth/token      … トークン発行（ライブラリが処理）
 *   /oauth/register   … 動的クライアント登録（Claude / ChatGPT が自動で使う）
 *   /.well-known/*    … OAuthメタデータ（ライブラリが処理）
 */
import { OAuthProvider, insufficientScope, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize } from "./auth";
import { createServer } from "./tools";

const SCOPE = "aliexpress";

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { auth?: { scope: string[] } }) {
    if (ctx.auth && !ctx.auth.scope.includes(SCOPE)) return insufficientScope(ctx.auth as any, [SCOPE]);
    return createMcpHandler(() => createServer(env), { route: "/mcp" })(request, env, ctx);
  },
};

const defaultHandler = {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    // OAuthProvider が env.OAUTH_PROVIDER にヘルパーを注入する
    if (url.pathname === "/authorize") return handleAuthorize(request, env as Env & { OAUTH_PROVIDER: OAuthHelpers });
    if (url.pathname === "/") {
      return new Response("AliExpress Affiliate MCP\nMCP endpoint: /mcp\n", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

// resource（公開URL）は環境ごとに違うので、最初のリクエスト時に env から組み立てる
let provider: OAuthProvider<Env> | undefined;
let providerFor: string | undefined;

function getProvider(env: Env): OAuthProvider<Env> {
  const base = (env.PUBLIC_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("PUBLIC_URL（このWorkerの公開URL）を wrangler.jsonc の vars に設定してください");
  if (provider && providerFor === base) return provider;
  provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE, "offline_access"],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      resource_name: "AliExpress Affiliate MCP",
    },
    accessTokenTTL: 60 * 60, // 1時間
    refreshTokenTTL: 60 * 60 * 24 * 90, // 90日（使っている間は延長）
    refreshTokenIdleTTL: 60 * 60 * 24 * 30,
  });
  providerFor = base;
  return provider;
}

export default {
  fetch(request, env, ctx) {
    return getProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
