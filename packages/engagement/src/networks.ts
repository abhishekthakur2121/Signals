// Network and user-agent knowledge used by the rules. Matching is by ASN organisation name
// (from an offline ASN database such as IPinfo Lite or DB-IP, loaded by the tracking service)
// because ASN numbers change hands; patterns are reviewed with every ruleset version.

/** Email security products and link-protection services that pre-fetch links. */
export const SECURITY_VENDOR_ORG =
  /\b(microsoft|proofpoint|mimecast|barracuda|cisco|ironport|forcepoint|trend ?micro|sophos|zscaler|fortinet|symantec|broadcom|trustwave|cloudmark|vade|hornetsecurity|libraesva|spamtitan|titanhq|checkpoint|check point|abnormal security|avanan|ironscales)\b/i;

/** Hosting / cloud networks: real people rarely browse from these. */
export const DATACENTER_ORG =
  /\b(amazon|aws|google( cloud| llc)?|digitalocean|ovh|hetzner|linode|akamai|vultr|oracle cloud|alibaba|tencent|leaseweb|choopa|contabo|scaleway|cloudflare|fastly|m247|datacamp|hostinger|ionos)\b/i;

/** Consumer and business ISPs (UK-weighted, extend as needed). Evidence for a person, not proof. */
export const ISP_ORG =
  /\b(british telecommunications|\bbt\b|virgin media|sky (uk|broadband)|talktalk|vodafone|ee limited|plusnet|telefonica|o2|three|hutchison|andrews & arnold|zen internet|hyperoptic|community fibre|kcom|comcast|verizon|at&t|charter|spectrum|cox|orange|deutsche telekom|telekom|free sas|bouygues|swisscom|telstra|optus|rogers|bell canada|telus|jio|airtel)\b/i;

export const APPLE_ORG = /\bapple\b/i;

/** Mail-client image proxies: an open via these means the image was fetched, not necessarily read. */
export const MAIL_IMAGE_PROXY_UA = /(GoogleImageProxy|YahooMailProxy|ggpht\.com)/i;

export const BOT_UA =
  /(bot\b|crawler|spider|preview|scanner|python-requests|python-urllib|curl\/|wget\/|go-http-client|java\/|okhttp|headlesschrome|phantomjs|libwww|httpclient|axios\/|node-fetch|barracuda|proofpoint|mimecast|safelinks|linkchecker|facebookexternalhit|slackbot|whatsapp|skypeuripreview|microsoft office|ms-office|outlook-ios|bingpreview)/i;

export const BROWSER_UA = /Mozilla\/5\.0 \(.+\).*(Safari|Chrome|Firefox|Edg)\//;
