import assets from "journal:assets";
import {handleApi} from "./api.mjs";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      try {
        if (env.JOURNAL) await env.JOURNAL.checkReady();
        else {
          await env.DB.prepare("SELECT id FROM messages LIMIT 0").all();
          await env.BUCKET.get("_readiness");
        }
        return Response.json({ready:true},{headers:{"Cache-Control":"no-store"}});
      } catch {
        return Response.json({ready:false},{status:503,headers:{"Cache-Control":"no-store"}});
      }
    }
    if (url.pathname.startsWith("/api/")) {
      const origin = request.headers.get("origin");
      if (request.method !== "GET" && origin && origin !== url.origin) {
        return Response.json({error: "请从本应用提交。"}, {status: 403});
      }
      return handleApi(request, env);
    }
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null,{status:405});
    const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : null;
    if (!asset) return new Response(null,{status:404});
    return new Response(request.method==="HEAD" ? null : asset[1],{headers:{
      "Content-Type": asset[0]+"; charset=utf-8", "Cache-Control": "private, no-cache",
      "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"
    }});
  }
};
