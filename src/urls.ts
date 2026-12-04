/**
 * AliExpress の各種URL（商品URL・短縮アフィリエイトリンク・アプリ共有リンク）から商品IDを取り出す
 */

const ALLOWED_HOST = /(^|\.)aliexpress\.(com|us|ru)$|(^|\.)aliexpress-media\.com$/i;
const ITEM_ID = /\/item\/(?:[^/?#]*\/)?(\d{8,20})\.html/i;
const PARAM_ID = /[?&](?:productIds?|product_id|itemId|objectId|x_object_id)=(\d{8,20})/i;

export function isAliExpressUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && ALLOWED_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/** URL 文字列（クエリ内の redirectUrl 等のエンコード済みURLも含む）から商品IDを探す */
export function extractProductId(raw: string): string | undefined {
  let s = raw;
  for (let i = 0; i < 3; i++) {
    const m = s.match(ITEM_ID) ?? s.match(PARAM_ID);
    if (m) return m[1];
    let decoded: string;
    try {
      decoded = decodeURIComponent(s);
    } catch {
      break;
    }
    if (decoded === s) break;
    s = decoded;
  }
  return undefined;
}

export interface ResolvedUrl {
  input: string;
  final_url?: string;
  product_id?: string;
  error?: string;
}

/**
 * 短縮リンク（s.click.aliexpress.com/e/… 、a.aliexpress.com/_… など）をリダイレクトをたどって展開する。
 * 外部への任意リクエストを防ぐため、aliexpress のドメイン以外にはアクセスしない。
 */
export async function resolveAliExpressUrl(
  input: string,
  fetchImpl: typeof fetch = fetch,
  maxHops = 8,
): Promise<ResolvedUrl> {
  const direct = extractProductId(input);
  if (direct) return { input, final_url: input, product_id: direct };
  if (!isAliExpressUrl(input)) return { input, error: "AliExpressのURLではありません" };

  let url = input;
  try {
    for (let hop = 0; hop < maxHops; hop++) {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          "Accept-Language": "ja,en;q=0.8",
        },
      });
      const loc = res.headers.get("Location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        const next = new URL(loc, url).toString();
        const id = extractProductId(next);
        if (id) return { input, final_url: next, product_id: id };
        if (!isAliExpressUrl(next)) return { input, final_url: next, error: "AliExpress以外へリダイレクトされました" };
        url = next;
        continue;
      }
      // 200 で JS リダイレクトする共有ページ対策：本文中の商品URLを探す
      const html = (await res.text()).slice(0, 200_000);
      const id = extractProductId(html);
      if (id) return { input, final_url: url, product_id: id };
      return { input, final_url: url, error: res.ok ? "商品ページではありません（キャンペーンページ等）" : `HTTP ${res.status}` };
    }
    return { input, final_url: url, error: "リダイレクトが多すぎます" };
  } catch (e) {
    return { input, final_url: url, error: e instanceof Error ? e.message : String(e) };
  }
}

export function canonicalItemUrl(productId: string): string {
  return `https://www.aliexpress.com/item/${productId}.html`;
}
