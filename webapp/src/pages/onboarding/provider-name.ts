/**
 * 首跑自动创建的模型配置名。
 *
 * 名字指代的对象是「一家模型服务」：引擎随时能换，模型 ID 在所有展示处都紧挨着名字
 * （「名字 · 模型 ID」），两者都不该进名字。取接口地址的域名，去掉 api./open./www.
 * 这类部署前缀；端口与其它主机名原样保留。
 */
export function providerNameForUrls(
  urls: { anthropicUrl: string | null; openaiUrl: string | null; geminiUrl: string | null },
  modelId: string,
): string {
  const raw = urls.anthropicUrl ?? urls.openaiUrl ?? urls.geminiUrl
  // 首跑各条路径都至少有一个地址（同一个地址刚通过自检）；这里只为类型收口。
  if (!raw) return modelId
  // 去掉前缀后仍要像域名才去：api.com 保持原样。
  return new URL(raw).host.replace(/^(?:api|open|www)\.(?=.*\.)/, '')
}
