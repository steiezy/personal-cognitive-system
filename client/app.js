import {openDraftStore} from "./drafts.js";

const $ = (id) => document.getElementById(id);
const HOME = "随手聊";
const icons = {
  book:'<path d="M12 5v15M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 3-2 7-2 10-1V4c-3-1-7-1-10 1Z"/>',
  chat:'<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2Z"/><path d="M7 9h10M7 13h7"/>',
  search:'<circle cx="10.5" cy="10.5" r="6.7"/><path d="m15.4 15.4 5 5"/>',
  folder:'<path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  folders:'<path d="M3 7V5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v1"/><path d="M5 9h5l2 2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z"/>',
  image:'<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8.5" r="1.4"/><path d="m4 17 5-5 3 3 3-4 5 6"/>',
  down:'<path d="m7 10 5 5 5-5"/>',
  close:'<path d="m6 6 12 12M18 6 6 18"/>',
  bulb:'<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.55 1.1 1.3 1.1 2.2h5c0-.9.4-1.65 1.1-2.2A6 6 0 0 0 12 3Z"/>',
  send:'<path d="M12 19V5m-6 6 6-6 6 6"/>',
  locate:'<circle cx="12" cy="12" r="6"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/><circle cx="12" cy="12" r="1"/>'
};
function drawIcon(host, name) {
  host.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24">' + icons[name] + "</svg>";
}
document.querySelectorAll("[data-icon]").forEach(el => drawIcon(el, el.dataset.icon));
function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}
function icon(name, cls) {
  const el = node("span", cls);
  drawIcon(el, name);
  return el;
}
function address(view, fields = {}) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) if (value) params.set(name, value);
  const qs = params.toString();
  return "#" + view + (qs ? "?" + qs : "");
}
function routeInfo() {
  const hash = location.hash.slice(1);
  const split = hash.indexOf("?");
  const path = split < 0 ? hash : hash.slice(0, split);
  return {view:["search","categories","timeline","courses","course","conclusions","conclusion"].includes(path) ? path : "chat", params:new URLSearchParams(split < 0 ? "" : hash.slice(split + 1))};
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid() {
  if (globalThis.crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const hex = Array.from(b, n => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}
async function request(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = typeof data?.error === "string" ? data.error : data?.error?.message;
    const error = new Error(message || (res.status === 401 ? "请先登录后再试。" : "请求失败，请稍后重试。"));
    error.status = res.status;
    throw error;
  }
  if (!data) throw new Error("收到的内容格式有误，请重新打开应用。");
  return data;
}

let messages = [];
let messagesById = new Map();
let relatedRecords = new Map();
let courses = [];
let chaptersById = new Map();
let loaded = false;
let loading = false;
let currentRoute = 0;
let previousView = "";
let searchRequest;
let conclusionRequest;
let draftScope = "";
let draftStore;
const drafts = new Map();
let conclusionsEnabled = false;
let conclusions = [];
let conclusionsBySource = new Map();
let conclusionsStatus = "idle";
let conclusionListRequest = 0;
const selectedSources = new Set();
let conclusionEditor = null;
function draftFor(routeCategory) {
  const key=JSON.stringify(routeCategory);
  if (!drafts.has(key)) {
    const chapterId=Array.isArray(routeCategory) ? routeCategory[0] : null;
    const defaultCategory=chapterId ? HOME : routeCategory;
    drafts.set(key, {key, routeCategory, chapterId, defaultCategory, id:uuid(), category:defaultCategory, text:"", photos:[], parentId:null, busy:false, status:"", error:false});
  }
  return drafts.get(key);
}
function currentDraft() {
  const {params}=routeInfo();
  const chapterId=params.get("chapter");
  return draftFor(chapterId ? [chapterId] : params.get("category") || HOME);
}
function setCourses(list) {
  courses=[...list].sort((a,b)=>a.title.localeCompare(b.title,"zh-CN") || a.id.localeCompare(b.id));
  chaptersById=new Map(courses.flatMap(course=>course.chapters.map(chapter=>[chapter.id,{chapter,course}])));
}
function messageAddress(message, fields={}) {
  const chapter=chaptersById.has(message.chapterId) ? message.chapterId : null;
  return address("chat",{category:chapter ? null : message.category,chapter,id:message.id,...fields});
}
function byDate(a,b) { return Date.parse(a.createdAt) - Date.parse(b.createdAt) || String(a.id).localeCompare(String(b.id)) }
function groups() {
  const grouped = new Map();
  for (const m of messages) {
    if (!grouped.has(m.category)) grouped.set(m.category, []);
    grouped.get(m.category).push(m);
  }
  return [...grouped.entries()].sort((a,b) => byDate(b[1].at(-1), a[1].at(-1)));
}
const day = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"long",day:"numeric"});
const time = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false});
function dateOf(m) { return new Date(m.createdAt) }
function refreshRecent() {
  const list = groups().slice(0, 10);
  $("recent-section").hidden = list.length === 0;
  $("recent-chats").replaceChildren(...list.map(([name]) => {
    const a = node("a","",name); a.href = address("chat",{category:name}); return a;
  }));
}
function empty(title, body, symbol) {
  $("content").classList.add("empty");
  const fragment = document.createDocumentFragment();
  fragment.append(icon(symbol, "empty-mark"), node("h2","empty-title",title));
  if (body) fragment.append(node("p","empty-desc",body));
  $("content").replaceChildren(fragment);
}
function backLink(label, href) {
  const a = $("back");
  a.hidden = !label;
  if (label) { a.href=href; a.textContent=label; }
}
function imageUrl(raw) {
  try {
    const url = new URL(raw, location.origin);
    if (url.origin === location.origin && ["http:","https:"].includes(url.protocol)) return url.href;
  } catch {}
  return "";
}
function photoGrid(images) {
  const grid = node("div", "photo-grid" + (images.length > 1 ? " multi" : ""));
  for (const photo of images) {
    const src=imageUrl(photo.url);
    if (!src) continue;
    const name=photo.name || "照片";
    const button=node("button","photo-open");
    button.type="button"; button.setAttribute("aria-label","放大查看 "+name);
    const img=node("img");
    img.src=src; img.alt=name; img.loading="lazy"; img.decoding="async";
    button.append(img);
    button.addEventListener("click",()=>{
      $("photo-title").textContent=name; $("full-photo").src=src; $("full-photo").alt=name;
      $("photo-dialog").showModal();
    });
    grid.append(button);
  }
  return grid;
}
function richText(text) {
  const block = node("p","message-text");
  const pattern = /\[\[(?:records\/)?([0-9a-f-]{36})(?:\.md)?(?:#[^\]|\r\n]*)?(?:\|([^\]\r\n]+))?\]\]|https?:\/\/[^\s<>“”‘’"，。！？，；、（）【】《》]+/giu;
  let pos=0;
  for (const match of text.matchAll(pattern)) {
    block.append(document.createTextNode(text.slice(pos,match.index)));
    if (match[1]) {
      const target=messagesById.get(match[1].toLowerCase());
      if (target) {
        const link=node("a","",match[2] || match[0]);
        link.href=messageAddress(target);
        block.append(link);
      } else {
        block.append(document.createTextNode(match[0]));
      }
      pos=match.index + match[0].length;
      continue;
    }
    let raw = match[0].replace(/[.,;!?]+$/u, "");
    while (raw.endsWith(")") && (raw.match(/\)/g)||[]).length > (raw.match(/\(/g)||[]).length) raw=raw.slice(0,-1);
    try {
      const url = new URL(raw);
      const a = node("a","",raw); a.href=url.href; a.target="_blank"; a.rel="noopener noreferrer"; block.append(a);
    } catch { block.append(document.createTextNode(raw)); }
    pos = match.index + raw.length;
  }
  block.append(document.createTextNode(text.slice(pos)));
  return block;
}
function relatedByMessage() {
  const byMessage=new Map();
  function add(message, entry) {
    if (!byMessage.has(message.id)) byMessage.set(message.id,[]);
    byMessage.get(message.id).push(entry);
  }
  for (const record of relatedRecords.values()) {
    const newer=messagesById.get(record.newId), older=messagesById.get(record.oldId);
    if (!newer || !older) continue;
    if (record.decision==="pending" || record.decision==="accepted") add(newer,{record,newer,older});
    if (record.decision==="accepted") add(older,{record,newer,older});
  }
  return byMessage;
}
function recordLink(message, label, sourceId) {
  const link=node("a","",label);
  const source=sourceId===message.id ? null : sourceId;
  link.href=messageAddress(message,{from:source && "related",source});
  return link;
}
function referencePreview(message) {
  const summary=message.text.trim() || message.images.map(image=>image.name).join("、");
  const stamp=dateOf(message);
  return summary.slice(0,160)+" · "+day.format(stamp)+" "+time.format(stamp);
}
function savedAt(value) {
  const date=new Date(value);
  return day.format(date)+" "+time.format(date);
}
function conclusionExcerpt(conclusion, limit=80) {
  const text=(conclusion.text || "").trim();
  return (text.length>limit ? text.slice(0,limit)+"…" : text) || "（没有判断文字）";
}
function sourceExcerpt(message, limit=160) {
  const text=message?.text.trim() || message?.images?.map(image=>image.name).join("、") || "";
  return text.length>limit ? text.slice(0,limit)+"…" : text;
}
function setConclusions(list) {
  conclusions=[...list].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt) || String(a.conclusionId).localeCompare(String(b.conclusionId)));
  conclusionsBySource=new Map();
  for (const conclusion of conclusions) {
    for (const source of conclusion.sourceIds || []) {
      if (!conclusionsBySource.has(source)) conclusionsBySource.set(source,[]);
      conclusionsBySource.get(source).push(conclusion);
    }
  }
}
function conclusionRetryButton() {
  const retry=node("button","conclusion-retry","重试");
  retry.type="button";
  retry.addEventListener("click",async()=>{
    if (retry.disabled) return;
    retry.disabled=true;
    if (await refreshConclusions()) {
      $("notice").textContent="结论列表已重新载入。";
      renderPage();
    } else {
      retry.disabled=false;
    }
  });
  return retry;
}
function conclusionLoadError() {
  const banner=node("div","conclusion-load-error");
  banner.setAttribute("role","alert");
  banner.append(node("span","conclusion-load-error-text","结论列表暂时无法更新，原记录上的反向链接可能不完整。"),
    conclusionRetryButton());
  return banner;
}
function syncSourceToggles() {
  for (const el of $("content").querySelectorAll(".source-toggle")) {
    const selected=selectedSources.has(el.dataset.source);
    el.textContent=selected ? "已选为依据" : "选为依据";
    el.setAttribute("aria-pressed",selected ? "true" : "false");
  }
}
function removeSelectedSource(sourceId) {
  selectedSources.delete(sourceId);
  syncSourceToggles();
  updateSelectionTray();
}
function updateSelectionTray() {
  const {view}=routeInfo();
  const show=conclusionsEnabled && selectedSources.size>0 && (view==="chat" || view==="search");
  $("selection-tray").hidden=!show;
  if (!show) return;
  $("selection-count").textContent="已选 "+selectedSources.size+" 条依据";
  $("selection-compose").href=address("conclusion",{ids:[...selectedSources].join(",")});
  $("selection-previews").replaceChildren(...[...selectedSources].map(sourceId=>{
    const message=messagesById.get(sourceId);
    const item=node("li","selection-preview");
    const preview=node("span","selection-preview-text",message ? referencePreview(message) : "原记录不可用");
    const remove=node("button","selection-remove","×");
    remove.type="button";
    remove.setAttribute("aria-label","移除依据："+(message ? referencePreview(message) : sourceId));
    remove.addEventListener("click",()=>removeSelectedSource(sourceId));
    item.append(preview,remove);
    return item;
  }));
}
function sourceToggle(message) {
  const selected=selectedSources.has(message.id);
  const button=node("button","source-toggle subtle-button",selected ? "已选为依据" : "选为依据");
  button.type="button";
  button.dataset.source=message.id;
  button.setAttribute("aria-pressed",selected ? "true" : "false");
  button.addEventListener("click",()=>{
    if (selectedSources.has(message.id)) selectedSources.delete(message.id);
    else selectedSources.add(message.id);
    syncSourceToggles();
    updateSelectionTray();
  });
  return button;
}
function setDraftParent(parentId) {
  const draft=currentDraft();
  if (!loaded || draft.busy) return;
  if (draft.parentId!==parentId) {
    draft.parentId=parentId;
    markEdited(draft);
    drawDraftReference(draft);
  }
  $("message-text").focus({preventScroll:true});
}
async function saveRelatedDecision(record, decision, card) {
  const scope=draftScope;
  const buttons=card.querySelectorAll("button");
  const status=card.querySelector(".related-status");
  const focused=card.contains(document.activeElement);
  for (const button of buttons) button.disabled=true;
  status.textContent="";
  try {
    const {relatedRecord}=await request("/api/related-records/"+record.newId+"/"+record.oldId,{
      method:"PUT",
      headers:{"content-type":"application/json",...scope && {"x-journal-draft-scope":scope}},
      body:JSON.stringify({decision})
    });
    if (scope!==draftScope) return;
    relatedRecords.set(relatedRecord.newId,relatedRecord);
    const byMessage=relatedByMessage();
    const source=card.closest(".message");
    for (const article of $("content").querySelectorAll(".message")) {
      const id=article.dataset.id;
      const panel=article.querySelector(".related-records");
      if (panel && (id===record.newId || id===record.oldId)) {
        panel.replaceChildren(...(byMessage.get(id)||[]).map(entry=>relatedCard(id,entry)));
      }
    }
    if (focused && source?.isConnected) {
      source.tabIndex=-1;
      source.focus({preventScroll:true});
    }
    $("notice").textContent=relatedRecord.decision==="accepted" ? "已接受这条相关记录。" : "已忽略这条建议。";
  } catch (error) {
    status.textContent=error.message || "暂时无法保存这项决定，请重试。";
    for (const button of buttons) button.disabled=false;
  }
}
function relatedCard(id, {record,newer,older}) {
  const pending=record.decision==="pending";
  const card=node("section","related-card");
  card.append(node("h3","related-title",pending ? "相关旧记录建议" : "相关记录"));
  if (record.topic && record.newClue && record.oldClue) {
    card.append(node("p","related-clue","共同线索「"+record.topic+"」。新记录提到「"+record.newClue+"」，旧记录提到「"+record.oldClue+"」。"));
  }
  const links=node("div","related-links");
  if (pending || id===older.id) links.append(recordLink(newer,"查看新记录原文",id));
  if (pending || id===newer.id) links.append(recordLink(older,"查看旧记录原文",id));
  card.append(links);
  if (pending) {
    const actions=node("div","related-actions");
    for (const [label,decision] of [["接受","accepted"],["忽略","ignored"]]) {
      const button=node("button",decision==="accepted" ? "solid" : "subtle-button",label);
      button.type="button";
      button.addEventListener("click",()=>void saveRelatedDecision(record,decision,card));
      actions.append(button);
    }
    const status=node("p","related-status");
    status.setAttribute("role","alert");
    card.append(actions,status);
  }
  return card;
}
function messageElement(m, context, originQuery="", related=[]) {
  const {view,params}=routeInfo();
  const marked=context==="chat" && view==="chat" && params.get("id")===m.id;
  const article=node("article","message" + (marked?" located":""));
  article.dataset.id=m.id;
  if (marked) article.tabIndex=-1;
  const metadata=node("div","meta");
  const stamp=node("time","",time.format(dateOf(m))); stamp.dateTime=m.createdAt;
  metadata.append(node("span","",context==="search"?m.category:"你"), document.createTextNode("·"), stamp);
  if (context==="search") metadata.append(document.createTextNode("· "+day.format(dateOf(m))));
  if (marked) metadata.append(node("span","marked","已定位"));
  const membership=chaptersById.get(m.chapterId);
  if (membership && !params.has("chapter") && context!=="course") {
    const chapterLink=node("a","",membership.chapter.title);
    chapterLink.href=address("course",{course:membership.course.id});
    metadata.append(chapterLink);
  }
  article.append(metadata);
  const parent=messagesById.get(m.parentId);
  if (parent) {
    const link=recordLink(parent,"查看引用的原文",m.id);
    link.className="record-reference";
    link.append(node("span","reference-preview",referencePreview(parent)));
    article.append(link);
  }
  if (m.text) article.append(richText(m.text));
  if (m.images?.length) article.append(photoGrid(m.images));
  if (context==="chat") {
    const continueButton=node("button","continue-record subtle-button","接着记");
    continueButton.type="button";
    continueButton.addEventListener("click",()=>setDraftParent(m.id));
    article.append(continueButton);
    if (conclusionsEnabled) article.append(sourceToggle(m));
    const panel=node("div","related-records");
    panel.append(...related.map(entry=>relatedCard(m.id,entry)));
    article.append(panel);
  } else {
    if (context==="search" && conclusionsEnabled) article.append(sourceToggle(m));
    const jump=node("a","jump");
    jump.href=context==="course"
      ? messageAddress(m,{from:context})
      : address("chat",{category:m.category,id:m.id,from:context,q:originQuery});
    jump.append(icon("locate"),document.createTextNode("定位到这条消息")); article.append(jump);
    article.addEventListener("click",event=>{
      if (!event.target.closest("a,button") && !window.getSelection()?.toString()) location.hash=jump.hash;
    });
  }
  const references=conclusionsBySource.get(m.id);
  if (references?.length) {
    const panel=node("section","conclusion-references");
    panel.append(node("h3","conclusion-references-title","引用这条记录的结论"));
    for (const conclusion of references) {
      const link=node("a","conclusion-reference",conclusionExcerpt(conclusion));
      link.href=address("conclusion",{id:conclusion.conclusionId});
      panel.append(link);
    }
    article.append(panel);
  }
  return article;
}
function appendMessages(list,context,target=$("content")) {
  const fragment=document.createDocumentFragment();
  const byMessage=context==="chat" ? relatedByMessage() : new Map();
  let lastDay="";
  for (const m of list) {
    const label=day.format(dateOf(m));
    if (label!==lastDay) { fragment.append(node("h2","date-separator",label)); lastDay=label; }
    fragment.append(messageElement(m,context,"",byMessage.get(m.id)));
  }
  target.append(fragment);
}
function placeAtEnd() { const box=$("scrollbox"); box.scrollTop=box.scrollHeight; }
function locate(id,run) {
  const msg=[...$("content").querySelectorAll(".message")].find(el=>el.dataset.id===id);
  if (!msg) { $("notice").textContent="没有找到这条原始消息。"; return; }
  const place=()=>{ if(run===currentRoute) msg.scrollIntoView({block:"center",behavior:"instant"}); };
  msg.focus({preventScroll:true}); place();
  // Reserve a second positioning pass for layout changes from already in-flight images.
  for (const img of $("content").querySelectorAll("img")) {
    if (!img.complete && img.getBoundingClientRect().top < msg.getBoundingClientRect().bottom) img.addEventListener("load",place,{once:true});
  }
}
async function showSearch(q,run) {
  if (!q) { empty("搜索之前的聊天","输入记得的词、链接，或换一种说法来找。","search"); return; }
  empty("正在查找","","search");
  searchRequest=new AbortController();
  try {
    const data=await request("/api/search?q="+encodeURIComponent(q),{signal:searchRequest.signal});
    if (run!==currentRoute) return;
    const results=data.messages || [];
    if (!results.length) { empty("没有找到相关消息","试试原话中的关键词，或缩短搜索内容。","search"); return; }
    $("content").classList.remove("empty");
    $("content").replaceChildren(node("p","result-count","找到 "+results.length+" 条相关消息"));
    for (const m of results) $("content").append(messageElement(m,"search",q));
  } catch(error) {
    if (run===currentRoute && error.name!=="AbortError") empty("搜索暂时不可用",error.message+" 可以再点一次查找。","search");
  }
}
function courseEntryForm(course) {
  const form=node("form","course-form");
  const label=node("label","",course?"章节标题":"课程名称");
  label.htmlFor="course-entry-title";
  const input=node("input");
  input.id=label.htmlFor; input.required=true; input.maxLength=120; input.autocomplete="off";
  const submit=node("button","solid",course?"添加章节":"创建课程");
  submit.type="submit";
  const fields=node("div","course-fields");
  fields.append(input,submit);
  const status=node("p","course-status");
  status.setAttribute("role","alert");
  form.append(label,fields,status);
  let previousTitle, id;
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if (submit.disabled) return;
    const title=input.value.trim();
    if (!title) {
      status.textContent="请输入"+label.textContent+"。";
      input.focus();
      return;
    }
    if (title!==previousTitle) { id=uuid(); previousTitle=title; }
    const scope=draftScope;
    submit.disabled=true; input.readOnly=true; status.textContent="";
    try {
      const data=await request(course ? "/api/courses/"+course.id+"/chapters" : "/api/courses",{
        method:"POST",
        headers:{"content-type":"application/json",...scope && {"x-journal-draft-scope":scope}},
        body:JSON.stringify({id,title})
      });
      if (scope!==draftScope) return;
      if (course) {
        const chapter=data.chapter;
        setCourses(courses.map(item=>item.id===course.id ? {
          ...item,
          chapters:item.chapters.filter(existing=>existing.id!==chapter.id).concat(chapter)
            .sort((a,b)=>a.position-b.position)
        } : item));
      } else if (!courses.some(item=>item.id===data.course.id)) {
        setCourses(courses.concat(data.course));
      }
      if (form.isConnected && !course) location.hash=address("course",{course:id});
      else if (["courses","course"].includes(routeInfo().view)) renderPage();
    } catch (error) {
      status.textContent=error.message;
    } finally {
      submit.disabled=false; input.readOnly=false;
    }
  });
  return form;
}
function showCourses() {
  const list=node("div","category-list");
  for (const course of courses) {
    const link=node("a","category-row");
    link.href=address("course",{course:course.id});
    link.append(icon("book","folder-icon"),node("strong","course-name",course.title),
      node("span","count",course.chapters.length+" 章"));
    list.append(link);
  }
  $("content").append(courseEntryForm(),list);
}
function showCourse(course) {
  const content=$("content");
  content.append(courseEntryForm(course));
  const byChapter=new Map(course.chapters.map(chapter=>[chapter.id,[]]));
  for (const message of messages) byChapter.get(message.chapterId)?.push(message);
  for (const chapter of course.chapters) {
    const section=node("section","course-chapter");
    const heading=node("div","chapter-heading");
    const write=node("a","subtle-button","从本章接着记");
    write.href=address("chat",{chapter:chapter.id});
    heading.append(node("h2","",chapter.title),write);
    section.append(heading);
    const notes=byChapter.get(chapter.id);
    if (notes.length) appendMessages(notes,"course",section);
    else section.append(node("p","chapter-empty","本章还没有笔记。"));
    content.append(section);
  }
}
function showConclusions() {
  if (!conclusionsEnabled) {
    empty("当前模式暂不支持结论","结论保存在启用 Vault 的数据里。","bulb");
    return;
  }
  if (!conclusions.length) {
    if (conclusionsStatus==="error") {
      empty("结论暂时无法读取","已有的结论不会丢失，点「重试」再加载一次。","bulb");
      $("content").append(conclusionRetryButton());
    } else if (conclusionsStatus==="loading") {
      empty("正在读取结论","","bulb");
    } else {
      empty("还没有结论","在聊天或搜索结果里点「选为依据」，再点输入框上方的「整理结论」。","bulb");
    }
    return;
  }
  if (conclusionsStatus==="error") $("content").append(conclusionLoadError());
  const list=node("div","conclusion-list");
  for (const conclusion of conclusions) {
    const link=node("a","conclusion-row");
    link.href=address("conclusion",{id:conclusion.conclusionId});
    link.append(node("strong","conclusion-excerpt",conclusionExcerpt(conclusion,120)),
      node("small","conclusion-meta",savedAt(conclusion.createdAt)+" · "+conclusion.sourceIds.length+" 条依据"));
    list.append(link);
  }
  $("content").append(list);
}
async function showConclusion(params, run) {
  if (!conclusionsEnabled) {
    empty("当前模式暂不支持结论","结论保存在启用 Vault 的数据里。","bulb");
    return;
  }
  if (params.has("ids")) {
    showNewConclusionEditor(params);
    return;
  }
  const conclusionId=(params.get("id")||"").toLowerCase();
  if (!UUID.test(conclusionId)) {
    empty("找不到这条结论","回到结论列表再看看。","bulb");
    return;
  }
  if (params.get("edit")==="1") {
    await showConclusionEditor(conclusionId, run);
    return;
  }
  conclusionRequest?.abort();
  conclusionRequest=new AbortController();
  const controller=conclusionRequest;
  empty("正在读取结论","","bulb");
  try {
    const data=await request("/api/conclusions/"+conclusionId,{signal:controller.signal});
    if (run!==currentRoute || controller.signal.aborted) return;
    drawConclusionDetail(data, params);
  } catch (error) {
    if (run!==currentRoute || controller.signal.aborted || error.name==="AbortError") return;
    if (error.status===404) empty("找不到这条结论","回到结论列表再看看。","bulb");
    else empty("结论暂时不可用",error.message+" 可以再打开一次。","bulb");
  }
}
function drawConclusionDetail(data, params) {
  const versions=Array.isArray(data?.versions) ? data.versions : [];
  const current=versions[0];
  if (!current) {
    empty("找不到这条结论","回到结论列表再看看。","bulb");
    return;
  }
  const requested=params.has("version") ? Number(params.get("version")) : null;
  const shown=requested===null ? current : versions.find(version=>version.version===requested);
  if (!shown) {
    empty("找不到这个版本","回到当前版本再看看。","bulb");
    return;
  }
  const old=shown.version!==current.version;
  const content=$("content");
  content.classList.remove("empty");
  content.replaceChildren();
  if (conclusionsStatus==="error") content.append(conclusionLoadError());
  if (old) {
    const banner=node("div","old-version");
    const back=node("a","","回到当前版本");
    back.href=address("conclusion",{id:current.conclusionId});
    banner.append(node("span","old-version-mark","旧版本"),back);
    content.append(banner);
  }
  const judgment=node("section","conclusion-current");
  judgment.append(node("h2","conclusion-heading","判断"),
    node("p","conclusion-text",shown.text),
    node("p","conclusion-meta","保存于 "+savedAt(shown.createdAt)+" · 版本 "+shown.version));
  content.append(judgment);
  const sources=node("section","conclusion-sources");
  sources.append(node("h2","conclusion-heading","依据"));
  for (const sourceId of shown.sourceIds) {
    sources.append(conclusionSourceCard(sourceId,current.conclusionId));
  }
  content.append(sources);
  if (!old) {
    const revise=node("a","subtle-button conclusion-revise","修订这条结论");
    revise.href=address("conclusion",{id:current.conclusionId,edit:"1"});
    content.append(revise);
  }
  const history=node("section","conclusion-history");
  history.append(node("h2","conclusion-heading","历史版本"));
  const list=node("ol","conclusion-version-list");
  for (const version of versions) {
    const item=node("li");
    const link=node("a","","版本 "+version.version+" · "+savedAt(version.createdAt));
    link.href=address("conclusion",{id:current.conclusionId,
      ...(version.version!==current.version && {version:String(version.version)})});
    if (version.version===shown.version) link.setAttribute("aria-current","page");
    item.append(link);
    if (version.version===current.version) item.append(node("span","version-current","当前版本"));
    list.append(item);
  }
  history.append(list);
  content.append(history);
}
function conclusionSourceCard(sourceId, conclusionId) {
  const card=node("section","conclusion-source");
  const message=messagesById.get(sourceId);
  if (!message) {
    card.append(node("p","source-excerpt","原记录不可用"));
    return card;
  }
  card.append(node("p","source-excerpt",sourceExcerpt(message)),
    node("p","source-meta",message.category+" · "+savedAt(message.createdAt)));
  if (message.images?.length) card.append(photoGrid(message.images));
  const locate=node("a","jump");
  locate.href=messageAddress(message,{from:"conclusion",source:conclusionId});
  locate.append(icon("locate"),document.createTextNode("定位到这条消息"));
  card.append(locate);
  return card;
}
function editorSourceRow(sourceId) {
  const message=messagesById.get(sourceId);
  const row=node("div","editor-source");
  const info=node("div","editor-source-info");
  info.append(node("p","source-excerpt",message ? sourceExcerpt(message) : "原记录不可用"));
  if (message) info.append(node("p","source-meta",message.category+" · "+savedAt(message.createdAt)));
  const remove=node("button","subtle-button","移除依据");
  remove.type="button";
  remove.setAttribute("aria-label","移除依据："+(message ? sourceExcerpt(message,30) : sourceId));
  remove.addEventListener("click",()=>{
    if (!conclusionEditor) return;
    conclusionEditor.sourceIds=conclusionEditor.sourceIds.filter(id=>id!==sourceId);
    drawEditorSources();
  });
  row.append(info,remove);
  return row;
}
function drawEditorSources() {
  const editor=conclusionEditor;
  if (!editor?.parts.sourcesEl) return;
  if (!editor.sourceIds.length) {
    editor.parts.sourcesEl.replaceChildren(node("p","editor-empty","还没有依据，点「添加依据」选择原记录。"));
    return;
  }
  editor.parts.sourcesEl.replaceChildren(...editor.sourceIds.map(editorSourceRow));
}
function openSourceDialog() {
  const editor=conclusionEditor;
  if (!editor) return;
  const checked=new Set(editor.sourceIds);
  $("source-choices").replaceChildren(...messages.map(message=>{
    const label=node("label","source-choice");
    const input=node("input");
    input.type="checkbox";
    input.checked=checked.has(message.id);
    input.dataset.id=message.id;
    input.setAttribute("aria-label",sourceExcerpt(message,60) || "图片记录 "+message.id);
    const info=node("span","source-choice-info");
    info.append(node("span","source-choice-text",sourceExcerpt(message,120) || "（只含图片的记录）"),
      node("small","source-choice-meta",message.category+" · "+savedAt(message.createdAt)));
    label.append(input,info);
    return label;
  }));
  $("source-dialog").showModal();
}
function drawConclusionEditor() {
  const editor=conclusionEditor;
  if (!editor) return;
  const content=$("content");
  content.classList.remove("empty");
  content.replaceChildren();
  const form=node("form","conclusion-editor");
  const label=node("label","","判断"); label.htmlFor="conclusion-judgment";
  const textarea=node("textarea","conclusion-judgment");
  textarea.id=label.htmlFor; textarea.rows=5; textarea.maxLength=100000;
  textarea.value=editor.text; textarea.placeholder="写下你的判断…";
  textarea.addEventListener("input",()=>{ editor.text=textarea.value; });
  const sourcesSection=node("section","editor-sources-section");
  sourcesSection.append(node("h2","conclusion-heading","依据"));
  const sourcesEl=node("div","editor-sources");
  editor.parts.sourcesEl=sourcesEl;
  const add=node("button","subtle-button editor-add","添加依据");
  add.type="button";
  add.addEventListener("click",openSourceDialog);
  const save=node("button","solid","保存结论");
  save.type="submit";
  editor.parts.save=save;
  const status=node("p","conclusion-status");
  status.setAttribute("role","alert");
  editor.parts.status=status;
  form.append(label,textarea,sourcesSection,sourcesEl,add,save,status);
  form.addEventListener("submit",event=>{ event.preventDefault(); void saveConclusionEditor(); });
  content.append(form);
  drawEditorSources();
}
function showNewConclusionEditor(params) {
  const ids=(params.get("ids")||"").split(",").map(value=>value.trim().toLowerCase())
    .filter(value=>UUID.test(value) && messagesById.has(value));
  const key="new:"+ids.join(",");
  if (!conclusionEditor || conclusionEditor.key!==key) {
    const conclusionId=uuid();
    conclusionEditor={key, conclusionId, baseVersion:0, revisionId:conclusionId,
      text:"", sourceIds:[...new Set(ids)], failedSignature:null, attempt:0, saving:false, parts:{}};
  }
  drawConclusionEditor();
}
async function showConclusionEditor(conclusionId, run) {
  conclusionRequest?.abort();
  conclusionRequest=new AbortController();
  const controller=conclusionRequest;
  empty("正在读取结论","","bulb");
  try {
    const data=await request("/api/conclusions/"+conclusionId,{signal:controller.signal});
    if (run!==currentRoute || controller.signal.aborted) return;
    const current=Array.isArray(data?.versions) ? data.versions[0] : null;
    if (!current) {
      empty("找不到这条结论","回到结论列表再看看。","bulb");
      return;
    }
    const key="revision:"+conclusionId+":"+current.version;
    if (!conclusionEditor || conclusionEditor.key!==key) {
      conclusionEditor={key, conclusionId, baseVersion:current.version, revisionId:null,
        text:current.text, sourceIds:[...current.sourceIds], failedSignature:null, attempt:0,
        saving:false, parts:{}};
    }
    drawConclusionEditor();
  } catch (error) {
    if (run!==currentRoute || controller.signal.aborted || error.name==="AbortError") return;
    if (error.status===404) empty("找不到这条结论","回到结论列表再看看。","bulb");
    else empty("结论暂时不可用",error.message+" 可以再打开一次。","bulb");
  }
}
async function refreshConclusions() {
  if (!conclusionsEnabled) return false;
  const ticket=++conclusionListRequest;
  if (!conclusions.length) conclusionsStatus="loading";
  try {
    const data=await request("/api/conclusions");
    if (ticket!==conclusionListRequest) return false;
    setConclusions(Array.isArray(data.conclusions) ? data.conclusions : []);
    conclusionsStatus="ready";
    return true;
  } catch {
    if (ticket!==conclusionListRequest) return false;
    conclusionsStatus="error";
    return false;
  }
}
async function saveConclusionEditor() {
  const editor=conclusionEditor;
  if (!editor || editor.saving) return;
  const text=editor.text.replaceAll("\r\n","\n");
  if (!text.trim()) { editor.parts.status.textContent="请写下判断。"; return; }
  if (!editor.sourceIds.length) { editor.parts.status.textContent="请至少选择一条依据。"; return; }
  const submittedSources=[...editor.sourceIds];
  const signature=JSON.stringify({text,sourceIds:submittedSources});
  if (!editor.revisionId || (editor.failedSignature!==null && editor.failedSignature!==signature)) {
    editor.revisionId=editor.baseVersion===0 ? editor.conclusionId : uuid();
  }
  const attempt=++editor.attempt;
  const scope=draftScope;
  editor.saving=true;
  editor.parts.save.disabled=true;
  editor.parts.status.textContent="正在保存…";
  try {
    const data=await request("/api/conclusions/"+editor.conclusionId+"/revisions",{
      method:"POST",
      headers:{"content-type":"application/json",...scope && {"x-journal-draft-scope":scope}},
      body:JSON.stringify({revisionId:editor.revisionId,baseVersion:editor.baseVersion,text,sourceIds:submittedSources})
    });
    if (attempt!==editor.attempt) return;
    editor.saving=false;
    const saved=data.version;
    if (!saved?.conclusionId || !Number.isSafeInteger(saved.version)) {
      throw new Error("暂时无法确认保存结果，请重试。");
    }
    if (conclusionEditor!==editor || !editor.parts.status?.isConnected) {
      await refreshConclusions();
      return;
    }
    const refreshed=await refreshConclusions();
    if (attempt!==editor.attempt || conclusionEditor!==editor || !editor.parts.status?.isConnected) return;
    const unchanged=editor.text.replaceAll("\r\n","\n")===text &&
      editor.sourceIds.length===submittedSources.length &&
      editor.sourceIds.every((source,index)=>source===submittedSources[index]);
    if (!unchanged) {
      editor.baseVersion=saved.version;
      editor.revisionId=uuid();
      editor.failedSignature=null;
      editor.parts.save.disabled=false;
      editor.parts.status.textContent="版本 "+saved.version+" 已保存；还有未保存的修改，请再次保存。";
      return;
    }
    selectedSources.clear();
    updateSelectionTray();
    conclusionEditor=null;
    $("notice").textContent=refreshed ? "结论已保存。" : "结论已保存，但结论列表暂时没有更新。";
    const next=address("conclusion",{id:saved.conclusionId});
    if(location.hash===next) renderPage(); else location.hash=next;
  } catch (error) {
    if (attempt!==editor.attempt) return;
    editor.saving=false;
    editor.failedSignature=signature;
    if (conclusionEditor!==editor || !editor.parts.status?.isConnected) return;
    editor.parts.save.disabled=false;
    editor.parts.status.replaceChildren();
    if (error.status===409) {
      editor.parts.status.append(
        document.createTextNode("这条结论已有更新，请打开最新版后再修订。 "));
      const link=node("a","","打开最新版");
      link.href=address("conclusion",{id:editor.conclusionId});
      editor.parts.status.append(link);
    } else {
      editor.parts.status.textContent=error.message || "保存失败，请重试。";
    }
  }
}
function renderPage() {
  const run=++currentRoute;
  searchRequest?.abort();
  conclusionRequest?.abort();
  const {view,params}=routeInfo(), category=params.get("category")||HOME;
  const chapterChat=view==="chat" && params.has("chapter");
  const membership=chapterChat ? chaptersById.get(params.get("chapter")) : null;
  const course=view==="course" ? courses.find(item=>item.id===params.get("course")) : membership?.course;
  const nav=view==="timeline" ? "categories" : view==="course" || chapterChat ? "courses"
    : view==="conclusion" ? "conclusions" : view;
  for (const a of document.querySelectorAll("[data-nav]")) {
    if(a.dataset.nav===nav) a.setAttribute("aria-current","page"); else a.removeAttribute("aria-current");
  }
  const title=({categories:"大类",search:"搜索聊天",courses:"课程",course:course?.title || "课程",
    conclusions:"结论",
    conclusion:params.has("ids") ? "整理结论" : params.get("edit")==="1" ? "修订结论" : "结论详情"})[view] ||
    (chapterChat ? membership?.chapter.title || "章节" : category);
  $("page-title").textContent=title; document.title=title+" · 拾记";
  $("where").textContent=chapterChat
    ? course?.title || "课程"
    : ({chat:"拾记 / 对话",categories:"拾记 / 时间线",timeline:"大类 / 时间线",search:"拾记 / 查找",courses:"拾记 / 学习",course:"课程 / 复习",
      conclusions:"拾记 / 结论",conclusion:"拾记 / 结论"})[view];
  $("compose-zone").hidden=view!=="chat" || (chapterChat && !membership);
  $("search-panel").hidden=view!=="search";
  document.querySelector(".search-shortcut").hidden=view==="search";
  updateSelectionTray();
  $("content").classList.remove("empty"); $("content").replaceChildren();
  $("scrollbox").scrollTop=0;
  backLink("");
  if (view==="course" || (chapterChat && !membership)) backLink("返回课程列表",address("courses"));
  if (view==="conclusion") {
    if (params.get("edit")==="1") backLink("返回结论",address("conclusion",{id:params.get("id")}));
    else if (!params.has("ids")) backLink("返回结论列表",address("conclusions"));
  }
  if (!$("compose-zone").hidden) {
    syncComposer();
    const relationSource=params.get("from")==="related" && messagesById.get(params.get("source"));
    const conclusionSource=params.get("from")==="conclusion" && params.get("source");
    if (params.get("from")==="search") backLink("返回搜索",address("search",{q:params.get("q")}));
    else if (params.get("from")==="timeline") backLink("返回时间线",address("timeline",{category}));
    else if (conclusionSource) backLink("返回结论",address("conclusion",{id:params.get("source")}));
    else if (relationSource) backLink("返回原来的记录",messageAddress(relationSource));
    else if (membership) backLink("返回课程复习",address("course",{course:course.id}));
    else if (category!==HOME) backLink("查看时间线",address("timeline",{category}));
  }
  if (!loaded && view!=="search") {
    empty(loading?"正在读取聊天":"暂时无法读取聊天","","chat"); previousView=view; return;
  }
  if (view==="conclusions") showConclusions();
  else if (view==="conclusion") void showConclusion(params,run);
  else if (view==="courses") showCourses();
  else if (view==="course") {
    if (course) showCourse(course);
    else empty("找不到这门课程","","book");
  } else if (chapterChat && !membership) {
    empty("找不到这个章节","","book");
  } else if (view==="categories") {
    const all=groups();
    if (!all.length) { empty("还没有大类","发送第一条消息后，它所在的大类会出现在这里。","folders"); }
    else {
      const groupList=node("div","category-list");
      for (const [name,list] of all) {
        const a=node("a","category-row"); a.href=address("timeline",{category:name});
        const info=node("div","category-info"); info.append(node("strong","",name),node("small","",day.format(dateOf(list.at(-1)))));
        a.append(icon("folder","folder-icon"),info,node("span","count",list.length+" 条")); groupList.append(a);
      }
      $("content").append(groupList);
    }
  } else if (view==="search") {
    const q=params.get("q")||""; $("query").value=q;
    void showSearch(q,run);
    if (previousView!=="search" && !q) $("query").focus({preventScroll:true});
  } else {
    const list=membership
      ? messages.filter(m=>m.chapterId===membership.chapter.id)
      : messages.filter(m=>m.category===category);
    if(view==="timeline") backLink("进入对话",address("chat",{category}));
    if(!list.length) {
      if(membership) empty("本章还没有笔记","在下方写下这章的想法。","book");
      else if(view==="chat") empty("此刻有什么想留下？","把原话、链接和照片放在同一条消息里。","chat");
      else empty("这里还没有记录","在这个大类的对话里发送第一条消息。","folder");
    } else {
      appendMessages(view==="timeline"?[...list].reverse():list,view);
      requestAnimationFrame(()=>{
        if (run!==currentRoute || view!=="chat") return;
        if(params.get("id")) locate(params.get("id"),run); else placeAtEnd();
      });
    }
  }
  if (conclusionsEnabled && conclusionsStatus==="error" && ["chat","search","timeline"].includes(view) &&
    !$("content").querySelector(".conclusion-load-error")) {
    $("content").append(conclusionLoadError());
  }
  previousView=view;
}
async function loadMessages() {
  if (loading) return;
  loading=true; $("global-error").hidden=true;
  if(!loaded) renderPage();
  try {
    const data=await request("/api/messages");
    if (!Array.isArray(data.messages)) throw new Error("无法读取消息列表。");
    const scope = typeof data.draftScope === "string" && /^[0-9a-f]{64}$/.test(data.draftScope) ? data.draftScope : "";
    if (scope !== draftScope) {
      for (const draft of drafts.values()) releaseDraftPhotos(draft);
      drafts.clear();
      draftScope = scope;
      draftStore = scope ? await restoreDrafts(scope, data.messages) : null;
    }
    const records=Array.isArray(data.relatedRecords) ? data.relatedRecords : [];
    relatedRecords=new Map(records.map(record=>[record.newId,record]));
    setCourses(data.courses || []);
    conclusionsEnabled=data.capabilities?.conclusions===true;
    $("nav-conclusions").hidden=!conclusionsEnabled;
    if(!conclusionsEnabled) {
      selectedSources.clear(); setConclusions([]);
      conclusionsStatus="idle";
    }
    messages=data.messages.sort(byDate);
    messagesById=new Map(messages.map(message=>[message.id,message]));
    if(conclusionsEnabled) await refreshConclusions();
    loaded=true; refreshRecent();
  } catch (error) {
    $("global-error-text").textContent=error.message || "暂时无法连接。"; $("global-error").hidden=false;
  } finally { loading=false; renderPage(); }
}

const MB=1024*1024;
const acceptedImages=new Set(["image/jpeg","image/png","image/webp","image/gif"]);
function hasDraftContent(draft) {
  return draft.text.length > 0 || draft.photos.length > 0 || draft.category !== draft.defaultCategory || Boolean(draft.parentId);
}
function previewPhoto(file) {
  return {file, preview:URL.createObjectURL(file)};
}
function releaseDraftPhotos(draft) {
  for (const photo of draft.photos) URL.revokeObjectURL(photo.preview);
}
async function restoreDrafts(scope, savedMessages) {
  try {
    const store = await openDraftStore(scope, uuid);
    void store.removeExpired().catch(() => {});
    const savedIds = new Set(savedMessages.map(message => message.id));
    for (const {routeCategory,id,category,text,files,attempted,parentId=null} of await store.getAll()) {
      if (savedIds.has(id)) {
        void store.remove(routeCategory, id).catch(() => {});
        continue;
      }
      Object.assign(draftFor(routeCategory), {id,category,text,photos:files.map(previewPhoto),attempted,parentId});
    }
    return store;
  } catch {
    return null;
  }
}
function renderDraftStatus(draft) {
  if ($("compose-zone").hidden || routeInfo().view !== "chat" || currentDraft() !== draft) return;
  const warning = hasDraftContent(draft) && (!draftStore || draft.storageError);
  $("draft-status").textContent = draft.status || (warning ? "此设备无法保存草稿，刷新后可能丢失。" : "");
  $("draft-status").classList.toggle("error", draft.error || (!draft.status && warning));
}
function setDraftStatus(draft, message, error=false) {
  draft.status=message; draft.error=error;
  renderDraftStatus(draft);
}
async function persistDraft(draft) {
  if (!draftStore) return;
  const {routeCategory,id,category,text,photos,attempted,parentId} = draft;
  const save = hasDraftContent(draft)
    ? draftStore.put({routeCategory,id,category,text,files:photos.map(photo => photo.file),attempted,parentId})
    : draftStore.remove(routeCategory, id);
  draft.pendingSave = save;
  const failed = await save.then(() => false, () => true);
  if (draft.pendingSave === save) {
    draft.storageError = failed;
    renderDraftStatus(draft);
  }
}
function sizeTextarea() {
  const area=$("message-text");
  area.style.height="auto";
  area.style.height=Math.min(area.scrollHeight+2,Math.min(innerHeight*.28,170))+"px";
}
function updateButtons(draft) {
  $("send").disabled=draft.busy || !loaded || (!draft.text.trim() && !draft.photos.length);
  $("send").querySelector("span").textContent=draft.busy?"发送中":"发送";
  $("message-text").readOnly=draft.busy || !loaded;
  $("attach").disabled=draft.busy || !loaded;
  $("choose-category").disabled=draft.busy || !loaded;
  $("cancel-reference").disabled=draft.busy || !loaded;
}
function markEdited(draft) {
  if(draft.attempted) { draft.id=uuid(); draft.attempted=false; }
  setDraftStatus(draft,""); updateButtons(draft);
  void persistDraft(draft);
}
function drawDraftPhotos(draft) {
  const target=$("draft-images");
  target.hidden=draft.photos.length===0;
  target.replaceChildren(...draft.photos.map(photo=>{
    const thumb=node("div","draft-thumb");
    const img=node("img"); img.src=photo.preview; img.alt=photo.file.name || "待发送的照片";
    const remove=node("button","remove-photo","×"); remove.type="button"; remove.disabled=draft.busy;
    remove.setAttribute("aria-label","移除 "+(photo.file.name || "照片"));
    remove.addEventListener("click",()=>{
      if(draft.busy) return;
      draft.photos=draft.photos.filter(p=>p!==photo); URL.revokeObjectURL(photo.preview);
      markEdited(draft); drawDraftPhotos(draft);
    });
    thumb.append(img,remove); return thumb;
  }));
}
function drawDraftReference(draft) {
  const parent=messagesById.get(draft.parentId);
  $("draft-reference").hidden=!draft.parentId;
  $("draft-reference-preview").textContent=parent ? referencePreview(parent) : "原消息暂时无法查看";
}
function syncComposer() {
  const draft=currentDraft();
  $("message-text").value=draft.text; $("draft-category").textContent=draft.category;
  renderDraftStatus(draft); drawDraftPhotos(draft); drawDraftReference(draft); updateButtons(draft);
  requestAnimationFrame(sizeTextarea);
}
function addFiles(files) {
  const draft=currentDraft();
  if(draft.busy || !loaded || !files.length) return;
  if(files.some(f=>!acceptedImages.has(f.type))) return setDraftStatus(draft,"支持 JPG、PNG、WebP 和 GIF 照片。",true);
  if(draft.photos.length+files.length>6) return setDraftStatus(draft,"每条消息最多添加 6 张照片。",true);
  if(files.some(f=>!f.size || f.size>8*MB)) return setDraftStatus(draft,"照片须有内容，每张最多 8 MB。",true);
  const bytes=draft.photos.reduce((sum,p)=>sum+p.file.size,0)+files.reduce((sum,f)=>sum+f.size,0);
  if(bytes+new Blob([draft.text]).size+8192>20*MB) return setDraftStatus(draft,"这条消息太大了，请分开发送照片。",true);
  draft.photos.push(...files.map(previewPhoto));
  markEdited(draft); drawDraftPhotos(draft);
}
async function sendMessage(event) {
  event.preventDefault();
  if ($("compose-zone").hidden || routeInfo().view!=="chat") return;
  const draft=currentDraft();
  if(draft.busy || !loaded || (!draft.text.trim() && !draft.photos.length)) return;
  const store = draftStore;
  const headers = draftScope ? {"x-journal-draft-scope":draftScope} : undefined;
  draft.busy=true; draft.attempted=true; updateButtons(draft); drawDraftPhotos(draft);
  setDraftStatus(draft,"正在保存…");
  try {
    await persistDraft(draft);
    const form=new FormData();
    form.append("id",draft.id); form.append("category",draft.category); form.append("text",draft.text);
    if (draft.parentId) form.append("parentId",draft.parentId);
    if (draft.chapterId) form.append("chapterId",draft.chapterId);
    for(const photo of draft.photos) form.append("images",photo.file,photo.file.name||"照片");
    const data=await request("/api/messages",{method:"POST",headers,body:form});
    const m=data.message;
    if(m?.id!==draft.id || typeof m.category!=="string" || !m.createdAt ||
      (m.parentId ?? null)!==draft.parentId || (m.chapterId ?? null)!==draft.chapterId) {
      throw new Error("暂时无法确认保存结果，请重试。");
    }
    await store?.remove(draft.routeCategory, draft.id).catch(() => {});
    if (drafts.get(draft.key)!==draft) return;
    if (data.relatedRecord) relatedRecords.set(m.id,data.relatedRecord);
    messages=messages.filter(item=>item.id!==m.id).concat(m).sort(byDate);
    messagesById.set(m.id,m);
    refreshRecent();
    releaseDraftPhotos(draft);
    const stillComposing=routeInfo().view==="chat" && currentDraft()===draft;
    drafts.delete(draft.key);
    if(stillComposing) {
      const next=draft.chapterId ? address("chat",{chapter:draft.chapterId})
        : address("chat",{category:m.category===HOME?null:m.category});
      if(location.hash!==next) location.hash=next;
      else renderPage();
    } else renderPage();
    $("notice").textContent=draft.chapterId ? "笔记已保存。" : "消息已保存到"+m.category+"。";
  } catch(error) {
    draft.busy=false;
    setDraftStatus(draft,error.message || "保存失败。内容还在输入框里，可以重试。",true);
    if(routeInfo().view==="chat" && currentDraft()===draft) { updateButtons(draft); drawDraftPhotos(draft); }
  }
}
function openCategories() {
  const draft=currentDraft();
  $("category-name").value=draft.category;
  const names=[...new Set([HOME,draft.category,...groups().map(([name])=>name)])];
  $("choices").replaceChildren(...names.map(name=>{
    const b=node("button","",name); b.type="button";
    b.addEventListener("click",()=>{ $("category-name").value=name; $("category-form").requestSubmit(); });
    return b;
  }));
  $("category-dialog").showModal(); $("category-name").select();
}

$("category-form").addEventListener("submit",event=>{
  event.preventDefault();
  const name=$("category-name").value.trim();
  if(!name) { $("category-name").focus(); return; }
  const draft=currentDraft();
  if(!draft.busy && draft.category!==name) { draft.category=name; $("draft-category").textContent=name; markEdited(draft); }
  $("category-dialog").close(); $("message-text").focus();
});
$("choose-category").addEventListener("click",openCategories);
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>$(b.dataset.close).close()));
for(const dialog of document.querySelectorAll("dialog")) dialog.addEventListener("click",e=>{
  if(e.target!==dialog) return;
  const r=dialog.getBoundingClientRect();
  if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) dialog.close();
});
$("photo-dialog").addEventListener("close",()=>$("full-photo").removeAttribute("src"));
$("composer").addEventListener("submit",sendMessage);
$("cancel-reference").addEventListener("click",()=>setDraftParent(null));
$("selection-clear").addEventListener("click",()=>{
  selectedSources.clear();
  syncSourceToggles();
  updateSelectionTray();
});
$("use-sources").addEventListener("click",()=>{
  const editor=conclusionEditor;
  if (!editor) { $("source-dialog").close(); return; }
  const checked=new Set([...$("source-choices").querySelectorAll("input[type=checkbox]")]
    .filter(input=>input.checked).map(input=>input.dataset.id));
  const kept=editor.sourceIds.filter(id=>checked.has(id));
  const added=messages.filter(message=>checked.has(message.id) && !editor.sourceIds.includes(message.id))
    .map(message=>message.id);
  editor.sourceIds=kept.concat(added);
  drawEditorSources();
  $("source-dialog").close();
});
$("attach").addEventListener("click",()=>$("file-picker").click());
$("file-picker").addEventListener("change",event=>{
  addFiles([...event.target.files]); event.target.value="";
});
$("message-text").addEventListener("input",event=>{
  const draft=currentDraft(); draft.text=event.target.value; markEdited(draft); sizeTextarea();
});
$("message-text").addEventListener("keydown",event=>{
  if((event.ctrlKey||event.metaKey) && event.key==="Enter" && !event.isComposing) {
    event.preventDefault(); $("composer").requestSubmit();
  }
});
$("message-text").addEventListener("paste",event=>{
  const data=event.clipboardData;
  if(!data?.files.length || currentDraft().busy) return;
  event.preventDefault(); addFiles([...data.files]);
  const extra=data.getData("text/plain");
  if(extra) {
    const area=event.target;
    area.setRangeText(extra,area.selectionStart,area.selectionEnd,"end");
    area.dispatchEvent(new Event("input"));
  }
});
let dragDepth=0;
for(const type of ["dragenter","dragover","dragleave","drop"]) {
  document.addEventListener(type,event=>{
    if(!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if(routeInfo().view!=="chat" || $("compose-zone").hidden) return;
    if(type==="dragenter") dragDepth++;
    if(type==="dragleave") dragDepth=Math.max(0,dragDepth-1);
    if(type==="drop") { dragDepth=0; addFiles([...event.dataTransfer.files]); }
    $("composer").classList.toggle("dragging",dragDepth>0);
  });
}
$("search-form").addEventListener("submit",event=>{
  event.preventDefault(); const dest=address("search",{q:$("query").value.trim()});
  if(location.hash===dest) renderPage(); else location.hash=dest;
});
$("retry-load").addEventListener("click",loadMessages);
window.addEventListener("hashchange",renderPage);
void loadMessages();
