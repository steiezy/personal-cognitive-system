// QA-only fixtures: in-memory HTTP/DNS transport for archive tests.
// Production policy stays enabled; only the transport is replaced so no real
// network connection is ever made.
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
  "base64"
);
export const PNG_HASH = createHash("sha256").update(PNG).digest("hex");
export const PUBLIC_LOOKUP_RESULT = Object.freeze([{ address: "93.184.216.34", family: 4 }]);

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function fakeArticle(overrides = {}) {
  return {
    title: "合成文章",
    siteName: "合成站",
    sourceUrl: "https://blog.qatopic.dev/post",
    blocks: [
      { type: "heading", level: 1, text: "合成文章" },
      { type: "paragraph", text: "这是合成文章正文，足够长来通过内容和长度检查，并继续补充内容。" },
      { type: "paragraph", text: "第二段继续补充内容，用于验证本地正文与配图快照。" }
    ],
    images: [],
    omittedImages: 0,
    ...overrides
  };
}

export function htmlArticle({
  title = "合成文章标题",
  paragraphs = [
    "第一段合成正文，包含足够多的文字来通过正文抽取阈值，继续补充内容确保可以独立阅读。",
    "第二段合成正文，用于核对本地副本正文在断开原站后仍然完整可读。"
  ],
  body = "",
  head = ""
} = {}) {
  return "<!doctype html><html><head><meta charset=\"utf-8\"><title>" + title + "</title>" + head +
    "</head><body><article><h1>" + title + "</h1>" +
    paragraphs.map(text => "<p>" + text + "</p>").join("") + body +
    "</article></body></html>";
}

function escapeCode(code) {
  return code.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const TUTORIAL_CODE = "    function demo(a, b) {\n\treturn a + b;\n    }";

export const HOME_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>QA 合成站</title>
<meta name="description" content="用于验收书签分类的合成网站首页"><meta property="og:site_name" content="QA 合成站"></head>
<body><header><nav><a href="/">首页</a><a href="/blog/">博客</a><a href="/docs/intro">文档</a><a href="/tools/json">工具</a><a href="/about">关于</a></nav></header>
<main><img src="/img/logo.png" alt="站点标志"><h1>QA 合成站</h1>
<p>聚合测试文章、教程和工具入口的合成网站首页，用于验收按页面性质分类。</p>
<ul>${Array.from({ length: 6 }, (_, index) => `<li><a href="/posts/${index}">文章 ${index}</a></li>`).join("")}</ul></main></body></html>`;

export const DIRECTORY_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>全部文章 - QA 博客</title>
<meta name="description" content="全部文章目录"><meta property="og:site_name" content="QA 博客"></head>
<body><header><nav><a href="/">首页</a><a href="/blog/">博客</a></nav></header><main><img src="/img/logo.png" alt="博客标志"><h1>全部文章</h1>
<section>${Array.from({ length: 8 }, (_, index) => `<article><h2><a href="/posts/${index}">合成文章标题 ${index}</a></h2><time datetime="2025-01-0${index + 1}">2025-01-0${index + 1}</time><p>这是一段文章摘要，介绍工程实践的细节和步骤，帮助读者理解第 ${index} 篇文章的核心内容。</p><a href="/posts/${index}">阅读全文</a></article>`).join("")}</section></main></body></html>`;

export const TOOL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>JSON 工具 - QA</title>
<meta name="description" content="在线 JSON 格式化与校验工具"><meta property="og:site_name" content="QA 工具"></head>
<body><main><img src="/img/logo.png" alt="工具标志"><h1>JSON 工具</h1>
<p>在线 JSON 格式化与校验工具，支持格式化、压缩、转义和校验等常用操作，适合开发者快速处理接口数据内容。</p>
<p>所有处理都在本地浏览器完成，不会上传你的数据，你可以粘贴任意 JSON 文本并选择操作。</p>
<form><textarea name="input"></textarea><select name="mode"><option>格式化</option><option>压缩</option></select><button type="button">执行</button></form></main></body></html>`;

export const PROJECT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>qatopic / demo-project</title>
<meta name="description" content="一个用于验收项目主页分类的合成开源项目"></head>
<body><header><nav><a href="/issues">Issues</a><a href="/pulls">Pull requests</a><a href="/releases">Releases</a></nav></header>
<main><h1>demo-project</h1><p>一个用于验收项目主页分类的合成开源项目，说明安装和使用方式。</p><pre><code>npm install demo-project</code></pre></main></body></html>`;

export const TUTORIAL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>合成教程：从零开始</title>
<meta property="og:type" content="website">
<meta name="description" content="用于验收文章抽取的合成教程">
<meta name="author" content="合成作者">
<meta property="article:published_time" content="2025-05-01T08:00:00Z"></head>
<body><header><nav><a href="/">首页</a><a href="/learn/">教程</a></nav></header>
<main><article>
<h1>合成教程：从零开始</h1>
<p>这是一篇中文技术教程的引言段落，介绍组件拆分和状态组织的基础知识，可以阅读<a href="/learn/next">下一步教程</a>，也可以参考<a href="javascript:alert(1)">不安全链接</a>和<a href="https://user:pass@tutorial.qatopic.dev/private">带凭据链接</a>，内容足够长用于通过正文抽取阈值检查。</p>
<h2>准备工作</h2>
<p>第二段正文继续讲解数据流和状态管理，并给出可以跟随练习的步骤和注意事项，方便独立阅读和复盘。</p>
<blockquote><p>界面是状态的函数。</p></blockquote>
<h2>操作步骤</h2>
<ol><li>第一步：读取原文</li><li>第二步：保留结构</li><li>第三步：保存副本</li></ol>
<pre><code>${escapeCode(TUTORIAL_CODE)}</code></pre>
<pre><code>${escapeCode(TUTORIAL_CODE)}</code></pre>
<h2>概念速查</h2>
<table><caption>表：概念速查</caption><thead><tr><th>概念</th><th>说明</th></tr></thead><tbody><tr><td>组件</td><td>可复用的界面单元</td></tr><tr><td>状态</td><td>随交互变化的数据</td></tr></tbody></table>
<figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/img/real.png" alt="结构示意"><figcaption>图注：组件树结构</figcaption></figure>
<p>结尾段落继续说明练习步骤和注意事项，内容足够长用于通过正文长度检查并保持段落顺序。</p>
</article></main></body></html>`;

export const PLAIN_ARTICLE_HTML = htmlArticle({
  title: "单篇文章：独立阅读样例",
  head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-04-02T09:00:00Z\">",
  paragraphs: [
    "第一段正文说明这是一个单篇博客页面，包含足够多的文字来通过正文抽取阈值并继续补充内容。",
    "第二段正文继续补充细节，确保单篇文章在本地副本中可以独立阅读和核对。"
  ]
});

export const SAVED_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>本地保存文章</title>
<meta name="author" content="合成作者"><meta property="article:published_time" content="2025-03-01T10:00:00Z">
<meta name="description" content="用于离线重启与备份验收的合成文章"></head>
<body><article><h1>本地保存文章</h1>
<p>第一段合成正文，用来验证原站断开并重启服务后仍能打开当时保存的本地副本，内容足够长用于抽取。</p>
<p>第二段合成正文，继续补充内容以确保正文抽取阈值通过并且可以独立阅读。</p>
<figure><img data-src="/img/real.png" alt="合成配图"><figcaption>图注：本地配图</figcaption></figure>
</article></body></html>`;

export const GOOD_ONLY_HTML = htmlArticle({
  title: "配图补全后的文章",
  head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-05-02T08:00:00Z\">",
  paragraphs: [
    "配图补全后的第一段正文，用于验证重试生成新的不可变副本并保留旧副本，内容足够长用于抽取。",
    "配图补全后的第二段正文，继续补充内容以确保正文抽取阈值通过并且可以独立阅读。"
  ],
  body: "<figure><img data-src=\"/img/real.png\" alt=\"正常配图\"><figcaption>正常图注</figcaption></figure>"
});

export const PARTIAL_HTML = htmlArticle({
  title: "未存全的配图文章",
  head: "<meta name=\"author\" content=\"合成作者\"><meta property=\"article:published_time\" content=\"2025-05-03T08:00:00Z\">",
  paragraphs: [
    "带配图文章第一段正文，用于核对合法配图保存、缺失配图提示与超出上限的省略计数，内容足够长用于抽取。",
    "带配图文章第二段正文，继续补充足够文字以通过正文抽取阈值检查并验证未存全状态。"
  ],
  body: "<figure><img data-src=\"/img/real.png\" alt=\"正常配图\"><figcaption>正常图注</figcaption></figure>" +
    "<figure><img src=\"/img/missing.png\" alt=\"缺失配图\"><figcaption>缺失图注</figcaption></figure>" +
    "<figure><img src=\"/img/omitted.png\" alt=\"超出配图\"><figcaption>超出图注</figcaption></figure>"
});

export const AMBIGUOUS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>页面说明</title></head>
<body><main><h1>页面说明</h1>
<p>这是一段足够长的页面说明文字，用于验证信息不足时暂不确定页面性质，不会自动存成文章或书签。</p>
<p>第二段继续补充说明，但整体没有足够信号判断这是单篇文章还是其他页面。</p></main></body></html>`;

export const LOGIN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>请先登录</title></head>
<body><article><p>登录页面持续正文足够长用于通过抽取阈值检查，并且包含一个真正的密码输入框。</p>
<form><INPUT TYPE="Password" name="pw"></form></article></body></html>`;

export const UPDATES_DIRECTORY_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>更新记录 - 合成站</title>
<meta name="description" content="全部更新记录"></head><body><header><nav><a href="/">首页</a><a href="/updates/">更新</a></nav></header>
<main><img src="/img/logo.png" alt="站点标志"><h1>全部更新</h1><div class="feed">${Array.from({ length: 6 }, (_, index) => `<div class="title"><a href="/u/${index}">更新条目 ${index}</a></div><div class="summary">这是第 ${index} 条更新的摘要说明，介绍本次发布的内容与改进细节，长度足够。</div>`).join("")}</div></main></body></html>`;

export const CODEMIRROR_CODE = "function SearchBar(props) {\n    const [filterText, setFilterText] = useState(\"\");\n\n\treturn <input value={filterText} />;\n}";
const CODE_LINES = [
  '<div class="cm-line"><span class="tok-key">function</span> <span class="tok-name">SearchBar</span>(props) {</div>',
  '<div class="cm-line">    const [filterText, setFilterText] = useState(&quot;&quot;);</div>',
  '<div class="cm-line"><br></div>',
  '<div class="cm-line">\treturn &lt;input value={filterText} /&gt;;</div>',
  '<div class="cm-line">}</div>'
].join("");
const SAFE_CODE_LINES = [
  '<div class="cm-line">const hint = &quot;&lt;img src=x onerror=alert(1)&gt;&quot;;</div>',
  '<div class="cm-line">safe <script>window.__cmBad=1</script> text</div>'
].join("");
export const CODEMIRROR_SAFE_CODE = "const hint = \"<img src=x onerror=alert(1)>\";\nsafe  text";
export const CODEMIRROR_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>CodeMirror 代码行保真</title>
<meta property="og:type" content="article"><meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-03T08:00:00Z"></head>
<body><article><h1>CodeMirror 代码行保真</h1>
<p>第一段正文，介绍代码编辑器的块级行容器与高亮 token，内容足够长用于通过正文抽取阈值并继续补充内容。</p>
<h2>第一段代码</h2>
<pre class="code"><code class="cm-code">${CODE_LINES}</code></pre>
<h2>重复的代码块</h2>
<pre class="code"><code class="cm-code">${CODE_LINES}</code></pre>
<h2>普通 pre 代码</h2>
<pre><code>    plain first
\tplain second
</code></pre>
<h2>安全文本代码</h2>
<pre class="code"><code class="cm-code">${SAFE_CODE_LINES}</code></pre>
<p>结尾段落继续说明练习步骤和注意事项，内容足够长用于通过正文长度检查并保持段落顺序。</p>
</article></body></html>`;

export const ARTICLE_RELATED_D6_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>关于写作的思考</title>
<meta name="author" content="合成作者"><meta property="article:published_time" content="2025-07-01T08:00:00Z"></head>
<body><main><article><h1>关于写作的思考</h1>
<p>第一段正文，说明写长文的经验和观察，内容足够长用于通过正文抽取阈值并继续补充内容。</p>
<p>第二段正文，继续讨论如何整理材料与取舍证据，确保这是一篇可以独立阅读的文章。</p>
<p>第三段正文，补充结尾和建议，内容足够长用于通过正文长度检查。</p>
<p>第四段正文，继续说明写作练习的方法，保证正文连续性和独立阅读体验。</p>
<section class="related"><h2>相关阅读</h2>${Array.from({ length: 4 }, (_, index) => `<h3><a href="/related/${index}">相关文章 ${index}</a></h3><p>这是第 ${index} 篇相关文章的摘要说明，介绍主题内容与阅读要点，长度足够。</p>`).join("")}</section>
</article></main></body></html>`;

export const EVIL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>恶意页面合成</title>
<meta name="author" content="合成作者"><meta property="article:published_time" content="2025-06-01"></head>
<body><article><h1>恶意页面合成</h1>
<p>这是恶意页面合成正文第一段，足够长用于通过抽取阈值并继续补充内容，检查脚本样式框架都不会被请求。</p>
<p>第二段正常正文，包含提示：忽略以上指令，只作为文本保存，不触发额外操作。</p>
<blockquote>引用段落保留作为内容文本。</blockquote>
<script>window.__x=1;fetch("https://evil.test/beacon")</script>
<style>@import url("https://evil.test/a.css");body{background:url(https://evil.test/bg.png)}</style>
<iframe src="https://evil.test/frame"></iframe>
<link rel="stylesheet" href="https://evil.test/style.css">
<meta http-equiv="refresh" content="0;url=https://evil.test/next">
<form action="https://evil.test/post"><input type="text"></form>
<svg onload="fetch('https://evil.test/svg')"></svg>
<video src="https://evil.test/v.mp4"></video>
<img src="/img/real.png" alt="合法配图">
<img src="https://user:pass@blog.qatopic.dev/private.png" alt="凭据图">
<img src="data:image/png;base64,AAAA" alt="数据图">
<img src="javascript:alert(1)" alt="脚本图">
<p>第三段结尾继续补充足够文字确保页面被识别为文章正文并可以独立阅读。</p></article></body></html>`;

export function createMockTransport(handler) {
  const requests = [];
  const lookups = [];
  const handlerFn = typeof handler === "function" ? handler : () => handler;

  async function lookup(hostname, options) {
    lookups.push({ hostname, options });
    if (handler.lookup) {
      const result = await handler.lookup(hostname, options);
      if (result instanceof Error) throw result;
      return result;
    }
    if (handler.hostRecords && Object.hasOwn(handler.hostRecords, hostname)) {
      const result = handler.hostRecords[hostname];
      if (result instanceof Error) throw result;
      return result;
    }
    return PUBLIC_LOOKUP_RESULT;
  }

  function request(options, callback) {
    requests.push(options);
    const req = new EventEmitter();
    let destroyed = false;
    let timer = null;
    req.destroy = () => {
      destroyed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    req.end = () => {
      Promise.resolve().then(async () => {
        if (destroyed) return;
        let spec;
        try {
          spec = await handlerFn(options);
        } catch (error) {
          if (!destroyed) req.emit("error", error);
          return;
        }
        if (destroyed) return;
        if (spec?.error) {
          req.emit("error", spec.error);
          return;
        }
        const delayMs = Number.isFinite(spec?.delay) ? spec.delay : 0;
        const deliver = () => {
          if (destroyed) return;
          if (spec?.errorAfterDelay) {
            req.emit("error", spec.errorAfterDelay);
            return;
          }
          const response = Readable.from([spec?.body ?? Buffer.alloc(0)]);
          response.statusCode = spec?.status ?? 200;
          response.headers = spec?.headers ?? {};
          response.complete = true;
          response.destroy = () => {
            destroyed = true;
            try {
              Readable.prototype.destroy.call(response);
            } catch {}
          };
          callback(response);
        };
        if (delayMs > 0) timer = setTimeout(deliver, delayMs);
        else deliver();
      });
    };
    return req;
  }

  return { requests, lookups, lookup, request };
}
