import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildSignBase, callAffiliateApi, sign, slimProduct, extractProducts, slimOrder, toMinorUnits } from "../src/aliexpress";
import { extractProductId, resolveAliExpressUrl } from "../src/urls";

const cfg = {
  appKey: "12345678",
  appSecret: "testsecret",
  trackingId: "test-tracking-id",
  currency: "JPY",
  language: "JA",
  shipTo: "JP",
};

describe("署名", () => {
  it("キー昇順で key+value を連結する", () => {
    expect(buildSignBase({ timestamp: "1", app_key: "k", method: "m", sign_method: "sha256" })).toBe(
      "app_keykmethodmsign_methodsha256timestamp1",
    );
  });

  it("Node の HMAC-SHA256（大文字hex）と一致する", async () => {
    const params = {
      app_key: "12345678",
      method: "aliexpress.affiliate.product.query",
      sign_method: "sha256",
      timestamp: "1733300000000",
      keywords: "android tablet",
      tracking_id: "test-tracking-id",
    };
    const expected = createHmac("sha256", "testsecret").update(buildSignBase(params)).digest("hex").toUpperCase();
    expect(await sign(params, "testsecret")).toBe(expected);
  });
});

describe("API呼び出し", () => {
  it("フォームで送信し、resp_result.result を返す", async () => {
    let sent: URLSearchParams | undefined;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      sent = new URLSearchParams(String(init.body));
      return Response.json({
        aliexpress_affiliate_product_query_response: {
          resp_result: {
            resp_code: 200,
            resp_msg: "success",
            result: {
              current_page_no: 1,
              total_page_no: 3,
              products: {
                product: [
                  {
                    product_id: 1005001234567890,
                    product_title: "Test Tablet",
                    target_sale_price: "19800",
                    target_original_price: "29800",
                    target_sale_price_currency: "JPY",
                    discount: "34%",
                    commission_rate: "7.0%",
                    promotion_link: "https://s.click.aliexpress.com/e/_test",
                    promo_code_info: { promo_code: "AP2000", code_value: "¥2,000 off" },
                  },
                ],
              },
            },
          },
        },
      });
    }) as unknown as typeof fetch;

    const result = await callAffiliateApi(cfg, "aliexpress.affiliate.product.query", { keywords: "tablet", empty: "" }, fakeFetch);
    expect(sent?.get("method")).toBe("aliexpress.affiliate.product.query");
    expect(sent?.get("sign_method")).toBe("sha256");
    expect(sent?.has("empty")).toBe(false);
    // 送信した値から署名を再計算して一致を確認
    const p = Object.fromEntries([...sent!.entries()].filter(([k]) => k !== "sign"));
    expect(sent?.get("sign")).toBe(await sign(p, cfg.appSecret));

    const products = extractProducts(result).map(slimProduct);
    expect(products[0]).toMatchObject({
      product_id: "1005001234567890",
      price: "19800",
      original_price: "29800",
      affiliate_link: "https://s.click.aliexpress.com/e/_test",
      promo_code: { code: "AP2000" },
    });
  });

  it("error_response を例外にする", async () => {
    const fakeFetch = (async () =>
      Response.json({ error_response: { code: "IncompleteSignature", msg: "The request signature does not conform", request_id: "abc" } })) as unknown as typeof fetch;
    await expect(callAffiliateApi(cfg, "aliexpress.affiliate.category.get", {}, fakeFetch)).rejects.toThrow(/IncompleteSignature/);
  });
});

describe("URLから商品ID", () => {
  it.each([
    ["https://ja.aliexpress.com/item/1005006543210987.html?spm=a2g0o", "1005006543210987"],
    ["https://www.aliexpress.com/item/1005006543210987.html", "1005006543210987"],
    ["https://m.aliexpress.com/item/1005006543210987.html", "1005006543210987"],
    [
      "https://star.aliexpress.com/share/share.htm?redirectUrl=https%3A%2F%2Fja.aliexpress.com%2Fitem%2F1005006543210987.html%3Fsrc%3Dx",
      "1005006543210987",
    ],
    ["https://s.click.aliexpress.com/e/_DmXyZ12", undefined],
  ])("%s", (url, id) => {
    expect(extractProductId(url)).toBe(id);
  });

  it("短縮リンクのリダイレクトをたどる", async () => {
    const hops: Record<string, Response> = {
      "https://s.click.aliexpress.com/e/_DmXyZ12": new Response(null, {
        status: 302,
        headers: { Location: "https://star.aliexpress.com/share/share.htm?platform=AE&redirectUrl=https%3A%2F%2Fja.aliexpress.com%2Fitem%2F1005006543210987.html" },
      }),
    };
    const fakeFetch = (async (u: string) => hops[u] ?? new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const r = await resolveAliExpressUrl("https://s.click.aliexpress.com/e/_DmXyZ12", fakeFetch);
    expect(r.product_id).toBe("1005006543210987");
  });

  it("AliExpress以外のURLにはアクセスしない", async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response("");
    }) as unknown as typeof fetch;
    const r = await resolveAliExpressUrl("https://example.com/foo", fakeFetch);
    expect(called).toBe(false);
    expect(r.error).toBeTruthy();
  });
});

describe("注文の整形", () => {
  it("セント単位の金額を通貨単位に直す", () => {
    const o = slimOrder({
      order_id: 1,
      paid_amount: "630",
      finished_amount: 0,
      estimated_paid_commission: 81,
      settled_currency: "USD",
    });
    expect(o.paid_amount).toBe(6.3);
    expect(o.finished_amount).toBe(0);
    expect(o.estimated_paid_commission).toBe(0.81);
    expect(o.estimated_finished_commission).toBeUndefined();
    expect(o.currency).toBe("USD");
  });
});

describe("価格フィルタの単位", () => {
  it("通貨の小数桁に合わせて最小単位に直す", () => {
    expect(toMinorUnits(12.5, "USD")).toBe(1250);
    expect(toMinorUnits(1500, "JPY")).toBe(1500);
    expect(toMinorUnits(3, "XXX1")).toBe(300);
  });
});
