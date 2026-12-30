import crypto from 'node:crypto';
import { imRpc, pbV, pbB, decodeFields } from './im.mjs';
import { parseTimeMs as parseTimeMsShared, fmtTimeMs, isValidTimeZone, DEFAULT_TZ } from './time_util.mjs';
import { suggestSimilar } from './cli_util.mjs';

const strF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 2 && e.buf);
  if (!x) return null;
  try { return x.buf.toString('utf8'); } catch { return null; }
};
const numF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 0);
  return x ? Number(x.v) : null;
};
const subF = (fields, f) => {
  const x = fields.find(e => e.f === f && e.wt === 2 && e.buf);
  return x ? decodeFields(x.buf) : null;
};
const cleanHtml = (s) => String(s || '')
  .replace(/<\/?h[b]?>/gi, '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .trim();

let activeTz = DEFAULT_TZ;

function fmtLocal(secOrMs, tz) {
  if (secOrMs === undefined || secOrMs === null || secOrMs === '' || !Number.isFinite(Number(secOrMs))) return null;
  const ms = Number(secOrMs) < 1e12 ? Number(secOrMs) * 1000 : Number(secOrMs);
  return fmtTimeMs(ms, tz || activeTz);
}

function parseTimeMs(input, { endOfDay = false } = {}) {
  return parseTimeMsShared(input, { endOfDay, timeZone: activeTz });
}

function urlObjTypeToKind(ot) {
  if (ot === 22) return 'docx';
  if (ot === 3 || ot === 2) return 'sheet';
  if (ot === 8) return 'bitable';
  if (ot === 0 || ot === 4) return 'folder';
  if (ot === 12) return 'file';
  return ot ? 'other' : 'unknown';
}

export async function runCollab(domain, sub, posArgs, flags, deps) {
  const { api, okJson, CliError, baseOrigin, resolveResource, wikiResolve, cookieHeaderFor, updateCookiesFromResponse, getUserId } = deps;
  activeTz = flags.tz ? String(flags.tz) : DEFAULT_TZ;
  if (!isValidTimeZone(activeTz)) throw new CliError('BAD_TZ', `无效时区 --tz: ${flags.tz}（支持 Asia/Shanghai、America/New_York 等 IANA 时区或 +08:00 偏移格式）`);
  const badTime = (label, val) => new CliError('BAD_TIME', `无法解析${label}: ${val}（支持 "2026-12-26"、"2026-12-26 14:00"、带时区 ISO 或时间戳；无时区字符串默认按 ${activeTz} 解析）`);
  const parseTimeStrict = (val, label, opts) => {
    if (val === undefined || val === null || val === '') return null;
    const ms = parseTimeMs(val, opts);
    if (ms === null) throw badTime(label, val);
    return ms;
  };
  const unknownSub = (validSubs) => {
    const v = validSubs.map(x => Array.isArray(x) ? String(x[0]) : String(x));
    const similar = suggestSimilar(sub, v);
    return new CliError('UNKNOWN_CMD', `未知 ${domain} 子命令: ${sub || '(空)'}${similar.length ? `（你是不是想用: ${similar.join(', ')}？）` : ''}`, {
      ...(similar.length ? { didYouMean: similar } : {}),
      availableCommands: [...new Set(v)],
      hint: `运行 fls ${domain === 'todo' ? 'task' : domain === 'comments' ? 'comment' : domain} --help 查看用法`,
    });
  };
  const gwCtx = { baseOrigin, cookieHeaderFor, updateCookiesFromResponse };
  const formPost = async (p, formObjOrParams, referer) => {
    const params = formObjOrParams instanceof URLSearchParams ? formObjOrParams : new URLSearchParams(Object.entries(formObjOrParams).map(([k, v]) => [k, String(v)]));
    return api(p, {
      method: 'POST',
      body: params.toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': referer || `${baseOrigin}/drive/me/` },
    });
  };

  // ---------------- Global Search ----------------
  if (domain === 'search') {
    const query = String(sub && sub !== '--help' ? [sub, ...posArgs].filter(x => x !== true).join(' ') : (flags.query || flags.q || '')).trim();
    if (!query) throw new CliError('MISSING_ARG', '请提供搜索关键词，例如: fls search 周报 --limit 20');
    const limit = Math.max(1, Math.min(Number(flags.limit || 20), 100));
    const typeFilter = flags.type ? String(flags.type).toLowerCase() : null;
    if (typeFilter && !['docx', 'sheet', 'bitable', 'wiki'].includes(typeFilter)) {
      throw new CliError('BAD_ARG', `--type 仅支持 docx / sheet / bitable / wiki（收到: ${flags.type}）`);
    }
    const tab = String(flags.tab || 'SEARCH_DOC_WEB');
    const tabPayload = tab === 'SEARCH_DOC_WEB'
      ? Buffer.from('0a0e5345415243485f444f435f57454212220807121a2a181801180218051809180818041803180b180c180e180f48011a0242001222080812184216180118021805180818041803180b180c180e180f48011a04320208001a020801', 'hex')
      : Buffer.concat([pbB(1, tab), pbB(3, pbV(1, 1))]);

    const sid = crypto.randomBytes(5).toString('hex');
    const items = [];
    const seen = new Set();
    let total = null;
    let pageToken = Buffer.alloc(0);
    let seq = 0;
    let pagesFetched = 0;
    const maxPages = Math.max(1, Math.ceil(limit / 15) + 1);
    while (items.length < limit && pagesFetched < maxPages) {
      seq += 1; pagesFetched += 1;
      const h = Buffer.concat([
        pbB(1, sid), pbV(2, seq), pbB(3, Buffer.from(query, 'utf8')), pbB(4, pageToken),
        pbB(5, tabPayload), pbB(6, 'zh_CN'), pbB(7, `${sid}_${seq}`),
        pbB(8, Buffer.from('280130014801', 'hex')),
        pbB(9, pbV(2, Math.max(20, Math.min(limit, 100)))), pbB(10, Buffer.from('10b401', 'hex')),
      ]);
      const r = await imRpc(11021, pbB(1, h), gwCtx);
      const meta = subF(r.inner, 1);
      if (meta) {
        total = numF(meta, 3) ?? total;
        const pj = strF(meta, 5);
        pageToken = pj ? Buffer.from(pj, 'utf8') : Buffer.alloc(0);
      }
      const rows = r.inner.filter(x => x.f === 2 && x.buf);
      if (!rows.length) break;
      let addedThisPage = 0;
      for (const it of rows) {
        const f = decodeFields(it.buf);
        const token = strF(f, 1);
        if (!token) continue;
        const f7 = subF(f, 7) || [];
        const f11 = subF(f7, 11);
        const f14 = subF(f7, 14);
        const d = f11 || f14 || [];
        const iconRaw = strF(d, 29);
        let objType = null;
        if (iconRaw) { try { objType = JSON.parse(iconRaw).obj_type ?? null; } catch {} }
        const url = strF(d, 4) || strF(d, 15) || null;
        if (!objType && url) {
          if (url.includes('/docx/')) objType = 22;
          else if (url.includes('/sheets/')) objType = 3;
          else if (url.includes('/base/')) objType = 8;
        }
        const isWiki = !!f14 || !!(url && url.includes('/wiki/'));
        let kind = urlObjTypeToKind(objType);
        if (kind === 'unknown' || kind === 'other') {
          if (url?.includes('/sheets/')) kind = 'sheet';
          else if (url?.includes('/base/')) kind = 'bitable';
          else if (url?.includes('/docx/')) kind = 'docx';
        }
        const updateSec = numF(d, 12) || numF(d, 11) || numF(d, 3) || null;
        const obj = {
          token, title: cleanHtml(strF(f, 3)) || '(无标题)', summary: cleanHtml(strF(f, 4)).slice(0, 220),
          url: url || (isWiki && strF(d, 19) ? `${baseOrigin}/wiki/${strF(d, 19)}` : null),
          kind, objType, isWiki, wikiToken: isWiki ? (strF(d, 19) || (url && url.includes('/wiki/') ? url.split('/wiki/')[1].split(/[?#]/)[0] : null)) : null,
          owner: strF(d, 5) || strF(d, 14) || null,
          spaceName: strF(d, 18) || null,
          updateTime: updateSec ? fmtLocal(updateSec) : null,
        };
        const dedupKey = `${obj.kind}|${obj.wikiToken || obj.token}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        addedThisPage += 1;
        if (!typeFilter || obj.kind === typeFilter || (typeFilter === 'wiki' && obj.isWiki)) items.push(obj);
      }
      if (addedThisPage === 0 && rows.length > 0) break;
      if (total !== null && pageToken.length === 0) break;
      if (items.length >= total) break;
    }
    return { ok: true, query, total, count: Math.min(items.length, limit), items: items.slice(0, limit) };
  }

  // ---------------- Permission & Members ----------------
  if (domain === 'perm') {
    const input = posArgs[0] || flags.url || flags.token;
    const r = await resolveResource(input);
    const ot = r.objType || (r.kind === 'sheet' ? 3 : r.kind === 'bitable' ? 8 : 22);
    if (sub === 'set-link') {
      const pArg = String(flags.perm || flags.level || posArgs[1] || 'view').toLowerCase();
      const mapVal = { view: 2, read: 2, '2': 2, edit: 3, write: 3, '3': 3 };
      const val = mapVal[pArg];
      if (!val) throw new CliError('BAD_ARG', '当前已验证支持 --perm view（组织内可阅读）或 --perm edit（组织内可编辑）');
      await api('/space/api/suite/permission/check_lock/public/update/', {
        method: 'POST', body: { token: r.token, type: ot, link_share_entity_v2: val },
        headers: { Referer: r.url || `${baseOrigin}/docx/${r.token}` },
      });
      const { json: uj } = await api('/space/api/suite/permission/public/update.v5/', {
        method: 'POST',
        body: { token: r.token, type: ot, perm_type: { link_share_entity: 2 }, link_share_entity: val },
        headers: { Referer: r.url || `${baseOrigin}/docx/${r.token}` },
      });
      okJson(uj, 'perm set-link');
      const { json: pv } = await api(`/space/api/suite/permission/public.v4/?token=${encodeURIComponent(r.token)}&type=${ot}`, { headers: { Referer: r.url || `${baseOrigin}/` } });
      const pp = okJson(pv, 'public.v4').perm_public || {};
      const current = pp.link_share_entity_v2 ?? pp.link_share_entity;
      return {
        ok: current === val, token: r.token, objType: ot, linkShareEntity: current, shareEntity: pp.share_entity,
        label: current === 3 ? '组织内获得链接的人可编辑' : current === 2 ? '组织内获得链接的人可阅读' : `link_share_entity=${current}`,
        verified: current === val,
      };
    }
    if (sub && sub !== 'get' && sub !== 'list') throw unknownSub(['get', 'set-link']);
    // default: get
    const { json: pv } = await api(`/space/api/suite/permission/public.v4/?token=${encodeURIComponent(r.token)}&type=${ot}`, { headers: { Referer: r.url || `${baseOrigin}/` } });
    const data = okJson(pv, 'public.v4');
    const pp = data.perm_public || {};
    const { json: mj } = await api(`/space/api/suite/permission/members.v2/?token=${encodeURIComponent(r.token)}&type=${ot}`, { headers: { Referer: r.url || `${baseOrigin}/` } });
    const md = mj.code === 0 ? (mj.data || {}) : {};
    const users = md.entities?.users || {};
    const members = (md.members || []).map(m => {
      const uid = String(m.member_id || m.id || m.user_id || m.suid || '');
      const u = users[uid] || {};
      return {
        id: uid || null,
        name: m.name || u.name || u.cn_name || u.display_name?.value || m.display_name || null,
        permType: m.perm_type ?? m.perm ?? m.role ?? null,
        type: m.type ?? m.member_type ?? null,
      };
    });
    return {
      ok: true, token: r.token, kind: r.kind, objType: ot, title: r.title || undefined,
      isOwner: !!data.is_owner,
      linkShare: {
        shareEntity: pp.share_entity,
        linkShareEntity: pp.link_share_entity,
        linkShareEntityV2: pp.link_share_entity_v2,
        label: pp.link_share_entity === 3 ? '组织内获得链接的人可编辑' : pp.link_share_entity === 2 ? '组织内获得链接的人可阅读' : `link_share_entity=${pp.link_share_entity}`,
      },
      externalAccessEntity: pp.external_access_entity,
      shareExternalScope: data.share_external_scope ?? pp.share_external_scope ?? null,
      securityEntity: pp.security_entity,
      copyEntity: pp.copy_entity,
      memberTotal: md.total_num ?? members.length,
      members: flags.full ? md.members : members,
    };
  }

  // ---------------- Comments ----------------
  if (domain === 'comment' || domain === 'comments') {
    const input = posArgs[0] || flags.url || flags.token;
    const r = await resolveResource(input);
    const ot = r.objType || (r.kind === 'sheet' ? 3 : r.kind === 'bitable' ? 8 : 22);
    const ref = r.url || `${baseOrigin}/docx/${r.token}`;
    if (sub === 'add') {
      const text = String(flags.text || flags.content || posArgs[1] || '').trim();
      if (!text) throw new CliError('MISSING_ARG', '请用 --text 指定评论内容');
      const form = new URLSearchParams({
        obj_type: String(ot), token: r.token, biz_type: '0', parent_type: '', parent_token: '',
        is_whole: '1', quote: '', content: text,
        comment_uuid: crypto.randomUUID(), reply_uuid: crypto.randomUUID(),
        extra: '{"image_list":[],"image_extra_list":{}}', comment_extra: '{"visibility":0}',
        notify: flags.notify === false || flags.notify === 'false' ? 'false' : 'true',
      });
      const { json } = await api('/space/api/comment/add/', {
        method: 'POST', body: form.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': ref },
      });
      const d = okJson(json, 'comment add');
      const c = d.comment || {};
      const first = (c.comment_list || [])[0] || {};
      return { ok: true, commentId: d.comment_id || c.comment_id || null, threadId: c.comment_id || null, text: first.content || d.content || text, userName: first.name || null, createTime: first.create_time || null };
    }
    if (sub && sub !== 'list' && sub !== 'ls') throw unknownSub(['list', 'add']);
    // list
    const { json: aj } = await api(`/space/api/comment/commentid/all?obj_type=${ot}&token=${encodeURIComponent(r.token)}&comment_type_list=0&comment_type_list=1&need_comment_relations=true`, {
      method: 'POST', headers: { 'Referer': ref },
    });
    const ad = okJson(aj, 'comment ids');
    const ids = [...(ad.wholeCommentIDs || []), ...(ad.partCommentIDs || [])];
    const threads = [];
    for (let i = 0; i < ids.length; i += 50) {
      const params = new URLSearchParams({
        obj_type: String(ot), token: r.token, need_msg_box_version: 'true', need_reply: 'true',
        need_reaction: 'true', no_need_comment_relations: 'true',
      });
      for (const id of ids.slice(i, i + 50)) params.append('comment_ids', id);
      const { json: bj } = await api('/space/api/comment/batch', {
        method: 'POST', body: params.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': ref },
      });
      const bd = okJson(bj, 'comment batch');
      for (const c of Object.values(bd.comments || {})) {
        const items = (c.comment_list || []).filter(x => !x.delete_flag).map(x => ({
          replyId: x.reply_id || null, userId: String(x.user_id || ''), name: x.name || null,
          text: x.content || '', createTime: x.create_time || null, updateTime: x.update_time || null,
        }));
        threads.push({
          commentId: c.comment_id, isWhole: c.is_whole === 1 || c.is_whole === true,
          resolved: c.finish === 1, quote: c.quote || null,
          createTime: c.create_timestamp ? fmtLocal(Number(c.create_timestamp)) : (items[0]?.createTime || null),
          messageCount: items.length, messages: items,
          text: items.map(x => x.text).join('\n'),
        });
      }
    }
    const onlyUnresolved = flags.unresolved !== undefined && flags.unresolved !== false;
    const out = onlyUnresolved ? threads.filter(t => !t.resolved) : threads;
    return { ok: true, token: r.token, count: out.length, comments: out };
  }

  // ---------------- Drive / Files / Folders / Wiki nodes ----------------
  if (domain === 'drive' || domain === 'files') {
    const extractFolderToken = (v) => {
      if (!v || v === true) return '';
      const s = String(v).trim();
      const m = s.match(/\/(?:drive\/)?folder\/([A-Za-z0-9_-]+)/);
      if (m) return m[1];
      if (/^https?:\/\//i.test(s)) return '';
      return s.split(/[?#]/)[0].trim();
    };
    const extractAnyToken = (v) => {
      if (!v || v === true) return '';
      const s = String(v).trim();
      const m = s.match(/\/(?:docx|docs|sheets|base|file|file_token)\/([A-Za-z0-9_-]+)/) || s.match(/\/(?:drive\/)?folder\/([A-Za-z0-9_-]+)/);
      if (m) return m[1];
      if (/^https?:\/\//i.test(s)) return '';
      return s.split(/[?#]/)[0].trim();
    };
    const resolveObjPathInfo = async (objToken, objType = 12) => {
      try {
        const { json } = await api(`/space/api/explorer/v2/obj/path/?obj_token=${encodeURIComponent(objToken)}&obj_type=${objType}&need_path=true`, { headers: { Referer: `${baseOrigin}/drive/me/` } });
        const pnodes = json?.data?.entities?.nodes || {};
        let nodeToken = null, name = null;
        for (const [k, v] of Object.entries(pnodes)) {
          if (v && (v.obj_token === objToken || v.objToken === objToken)) {
            nodeToken = String(v.token || k);
            name = v.name || null;
            break;
          }
        }
        return { nodeToken, name, pathKeys: Object.keys(pnodes), pathNames: Object.values(pnodes).map(n => n?.name).filter(Boolean), pathCount: Object.keys(pnodes).length };
      } catch {
        return { nodeToken: null, name: null, pathKeys: [], pathNames: [], pathCount: 0 };
      }
    };
    const extractFileToken = (v) => {
      const s = String(v || '');
      const m = s.match(/\/file\/([A-Za-z0-9_-]+)/);
      return m ? m[1] : null;
    };
    const renameDriveFile = async (fileToken, name) => {
      const { json } = await api('/space/api/box/file/update_info/', {
        method: 'POST', body: { file_token: fileToken, name },
        headers: { 'Content-Type': 'application/json', Referer: `${baseOrigin}/file/${fileToken}` },
      });
      okJson(json, '云盘文件改名 (update_info)');
      let verified = false, curName = name;
      for (let i = 0; i < 3; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 600));
        const info = await resolveObjPathInfo(fileToken, 12);
        if (info.name !== null) { curName = info.name; verified = info.name === name; if (verified) break; }
      }
      return { ok: verified, verified, scope: 'drive file', fileToken, name: curName, requestedName: name };
    };
    const renameDriveFolder = async (folderToken, name) => {
      const { json } = await formPost('/space/api/explorer/v2/rename/', { token: folderToken, name });
      okJson(json, 'drive folder rename');
      let verified = false, curName = name;
      for (let i = 0; i < 3; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 600));
        const info = await resolveObjPathInfo(folderToken, 0);
        if (info.name !== null) { curName = info.name; verified = info.name === name; if (verified) break; }
      }
      return { ok: verified, verified, scope: 'drive folder', token: folderToken, name: curName, requestedName: name };
    };

    const mapNode = (n) => {
      const t = n.obj_type ?? n.type ?? 0;
      return {
        token: n.obj_token || n.token, name: n.name,
        url: n.url || null,
        objType: t, kind: t === 0 ? 'folder' : urlObjTypeToKind(t),
        isFolder: t === 0,
        createTime: n.create_time ? fmtLocal(n.create_time) : null,
        editTime: n.edit_time ? fmtLocal(n.edit_time) : null,
      };
    };
    if (sub === 'mkdir') {
      const name = String(flags.name || posArgs[0] || '').trim();
      if (!name) throw new CliError('MISSING_ARG', '请用 --name 指定文件夹名称');
      const parent = extractFolderToken(flags.parent || flags['parent-token'] || '');
      const { json } = await formPost('/space/api/explorer/v2/create/folder/', { parent_token: parent, name, desc: '', source: '0' });
      const d = okJson(json, 'drive mkdir');
      const nodes = d.entities?.nodes || {};
      const found = Object.values(nodes).find(n => n.name === name) || Object.values(nodes)[0];
      const tok = found ? (found.obj_token || found.token) : (d.token || d.obj_token || null);
      return { ok: true, token: tok, name: found?.name || name, url: found?.url || (tok ? `${baseOrigin}/drive/folder/${tok}` : null), parentToken: parent || null };
    }
    if (sub === 'ls' || sub === 'list') {
      const limit = Math.max(1, Math.min(Number(flags.limit || 50), 200));
      const folderTok = extractFolderToken(flags.folder || (sub === 'ls' && posArgs[0]) || '');
      if (folderTok) {
        const parts = ['length=' + limit, 'asc=0', 'rank=3', 'thumbnail_mode=0'];
        for (const t of [0, 2, 22, 44, 3, 30, 8, 11, 12]) parts.push(`obj_type=${t}`);
        parts.push(`token=${encodeURIComponent(folderTok)}`);
        const { json } = await api(`/space/api/explorer/v3/children/list/?${parts.join('&')}`, { headers: { Referer: `${baseOrigin}/drive/folder/${folderTok}` } });
        const d = okJson(json, 'folder children');
        const nodes = d.entities?.nodes || {};
        const rawList = Array.isArray(d.node_list) ? d.node_list.map(t => nodes[t]).filter(Boolean) : Object.values(nodes);
        const list = rawList.filter(n => !n.delete_flag).map(mapNode);
        return { ok: true, folderToken: folderTok, total: d.total ?? list.length, count: list.length, items: list };
      }
      const { json } = await api(`/space/api/explorer/v3/my_space/folder/?asc=0&rank=3&thumbnail_mode=0&length=${limit}`, { headers: { Referer: `${baseOrigin}/drive/me/` } });
      const d = okJson(json, 'root folders');
      const rn = d.entities?.nodes || {};
      const rawRoots = Array.isArray(d.node_list) ? d.node_list.map(t => rn[t]).filter(Boolean) : Object.values(rn);
      const folders = rawRoots.filter(n => !n.delete_flag).map(mapNode).filter(x => x.name !== '我的空间');
      return { ok: true, scope: 'root folders (我的文件夹根目录)', count: folders.length, folders, hint: '查看某个文件夹内的文档用 fls drive ls --folder <文件夹token或链接>；最近文档用 fls docs recent' };
    }
    if (sub === 'rename') {
      const target = posArgs[0] || flags.token || flags.url;
      const name = String(flags.name || posArgs[1] || '').trim();
      if (!target || !name) throw new CliError('MISSING_ARG', '用法: fls drive rename <链接或token> --name "新名称"');
      const tStr = String(target);
      if (flags['dry-run']) {
        let currentName = null, scope = 'drive token';
        try {
          if (tStr.includes('/wiki/') || flags.wiki) {
            const w = await wikiResolve(tStr.includes('/wiki/') ? tStr.split('/wiki/')[1].split(/[?#]/)[0] : tStr);
            currentName = w.title; scope = 'wiki node';
          } else {
            const ft = extractFileToken(tStr);
            const info = ft ? await resolveObjPathInfo(ft, 12) : await resolveObjPathInfo(extractAnyToken(target), 0);
            currentName = info.name; scope = ft ? 'drive file' : 'drive folder/token';
          }
        } catch {}
        return { ok: true, dryRun: true, action: 'drive rename', scope, target, currentName, newName: name, hint: 'dry-run 预演完成：未执行任何改名。' };
      }
      if (tStr.includes('/wiki/') || flags.wiki) {
        const tok = tStr.includes('/wiki/') ? tStr.split('/wiki/')[1].split(/[?#]/)[0] : tStr;
        const w = await wikiResolve(tok);
        const { json } = await api('/space/api/wiki/v2/tree/update_title/', {
          method: 'POST', body: { space_id: w.spaceId, wiki_token: w.wikiToken, name },
          headers: { Referer: `${baseOrigin}/wiki/${w.wikiToken}` },
        });
        okJson(json, 'wiki rename');
        deps.invalidateWikiCache?.(w.wikiToken);
        const after = await wikiResolve(w.wikiToken);
        return { ok: after.title === name, scope: 'wiki node', wikiToken: w.wikiToken, objToken: w.objToken, title: after.title, verified: after.title === name };
      }
      const fileTokFromUrl = extractFileToken(tStr);
      if (fileTokFromUrl || flags['file-token']) {
        return await renameDriveFile(fileTokFromUrl || String(flags['file-token']), name);
      }
      const t = extractAnyToken(target);
      if (!t) throw new CliError('BAD_ARG', `无法从「${target}」中提取文件或文件夹 token（支持 /file/、/docx/、/sheets/、/base/、/drive/folder/ 链接或纯 token）`);
      if (t.startsWith('nod')) {
        try {
          const { json } = await api('/space/api/box/file/update_info/', { method: 'POST', body: { file_token: t, name } });
          if (json.code === 0) return renameDriveFile(t, name);
        } catch {}
      }
      let folderRes = null;
      try { folderRes = await renameDriveFolder(t, name); if (folderRes.ok) return folderRes; } catch {}
      try { return await renameDriveFile(t, name); } catch {}
      try {
        const w = await wikiResolve(t);
        await api('/space/api/wiki/v2/tree/update_title/', {
          method: 'POST', body: { space_id: w.spaceId, wiki_token: w.wikiToken, name },
          headers: { Referer: `${baseOrigin}/wiki/${w.wikiToken}` },
        });
        deps.invalidateWikiCache?.(w.wikiToken);
        const after = await wikiResolve(w.wikiToken);
        return { ok: after.title === name, scope: 'wiki node (auto fallback)', wikiToken: w.wikiToken, title: after.title, verified: after.title === name };
      } catch {}
      throw new CliError('RENAME_FAILED', `重命名「${target}」失败：既不是可改名的云盘文件夹/文件 token，也不是 wiki 节点（请确认链接与编辑权限）`, { hint: '云盘 /file/ 链接直接用完整链接传入；知识库文档请用 /wiki/ 链接或 docs 内标题' });
    }
    if (sub === 'mv' || sub === 'move') {
      const src = posArgs[0] || flags.token;
      const dest = extractFolderToken(flags.to || flags.dest || flags.folder || posArgs[1]);
      if (!src || !dest) throw new CliError('MISSING_ARG', '用法: fls drive mv <云盘文件或文件夹token/链接> --to <目标文件夹token/链接或token>（--to 必须是云盘文件夹链接或 token；wiki 节点移动位置未封装）');
      const sStr = String(src);
      const isFolderSrc = /\/(?:drive\/)?folder\//.test(sStr);
      const isFileUrl = /\/file\//.test(sStr);
      const objTokenForPath = isFolderSrc ? extractFolderToken(sStr) : (isFileUrl ? extractFileToken(sStr) : extractAnyToken(sStr));
      const objTypeForPath = isFolderSrc ? 0 : (isFileUrl ? 12 : (/docx\/|docs\//.test(sStr) ? 22 : /sheets\//.test(sStr) ? 3 : /base\//.test(sStr) ? 8 : 12));
      let srcTok = null;
      if (isFolderSrc) srcTok = objTokenForPath;
      else {
        const info0 = await resolveObjPathInfo(objTokenForPath, objTypeForPath);
        srcTok = info0.nodeToken || (sStr.startsWith('nod') ? sStr : (isFileUrl ? null : objTokenForPath));
      }
      if (!srcTok) throw new CliError('BAD_ARG', `无法解析源文件「${src}」的移动节点 token（请确认链接有效且你有权限访问）`);
      if (flags['dry-run']) {
        const info = await resolveObjPathInfo(objTokenForPath, objTypeForPath);
        return { ok: true, dryRun: true, action: 'drive mv', srcToken: srcTok, currentPathNames: info.pathNames, destFolderToken: dest, hint: 'dry-run 预演完成：未移动任何文件或文件夹。' };
      }
      const moveForm = { src_token: srcTok, dest_token: dest };
      const { json } = await formPost('/space/api/explorer/v2/move/', moveForm);
      okJson(json, 'drive move');
      let verified = null, pathNames = [];
      for (let i = 0; i < 4; i++) {
        await new Promise(r => setTimeout(r, i === 0 ? 800 : 1000));
        const info = await resolveObjPathInfo(objTokenForPath, objTypeForPath);
        pathNames = info.pathNames;
        const ancestorKeys = info.pathKeys.filter(k => k !== srcTok);
        if (ancestorKeys.includes(dest)) { verified = true; break; }
        if (info.pathCount > 0) verified = false;
      }
      return { ok: verified !== false, token: srcTok, destFolderToken: dest, verified, pathNames, ...(!verified ? { hint: '移动接口已受理但读回父路径尚未确认变更（可能异步任务延迟），可稍后 fls drive ls --folder 核对' } : {}) };
    }
    if (sub === 'rm' || sub === 'delete' || sub === 'trash') {
      const raw = (posArgs.length ? posArgs.join(',') : String(flags.token || flags.tokens || '')).split(',').map(s => s.trim()).filter(Boolean);
      if (!raw.length) throw new CliError('MISSING_ARG', '请提供要移入回收站的文件/文件夹链接或 token（移入回收站，可在飞书回收站恢复）');
      if (flags['dry-run']) {
        const wouldTrash = [];
        for (const item of raw) {
          if (String(item).includes('/wiki/')) {
            const w = await wikiResolve(String(item).split('/wiki/')[1].split(/[?#]/)[0]);
            wouldTrash.push({ input: item, type: 'wiki', title: w.title, wikiToken: w.wikiToken });
          } else {
            const isF = /\/file\//.test(String(item));
            const tok = extractAnyToken(item);
            const info = await resolveObjPathInfo(isF ? extractFileToken(item) : tok, isF ? 12 : 0);
            wouldTrash.push({ input: item, type: 'drive', name: info.name, token: tok });
          }
        }
        return { ok: true, dryRun: true, action: 'drive rm', count: wouldTrash.length, wouldTrash, hint: 'dry-run 预演完成：未移入任何文件到回收站。确认无误后去掉 --dry-run 执行。' };
      }
      const results = [];
      const verifyQueue = [];
      for (const item of raw) {
        if (String(item).includes('/wiki/')) {
          const wt = String(item).split('/wiki/')[1].split(/[?#]/)[0];
          let w = null;
          try { w = await wikiResolve(wt); }
          catch (e) {
            if (e?.code === 'AUTH_EXPIRED' || e?.code === 'NO_SESSION') throw e;
            results.push({ input: item, type: 'wiki', wikiToken: wt, movedToTrash: true, alreadyTrashed: true, verifiedRemoved: true, taskId: null });
            continue;
          }
          const { json } = await api('/space/api/wiki/v2/tree/del_node/', {
            method: 'POST',
            body: { space_id: w.spaceId, wiki_token: w.wikiToken, auto_delete_mode: 2, synergy_uuid: String(Date.now()) + String(Math.floor(Math.random() * 1000)), apply: 1 },
            headers: { Referer: `${baseOrigin}/wiki/${w.wikiToken}` },
          });
          deps.invalidateWikiCache?.(w.wikiToken);
          if (json.code !== 0) {
            let gone = false;
            try { await wikiResolve(w.wikiToken); } catch (e2) { if (e2?.code === 'AUTH_EXPIRED' || e2?.code === 'NO_SESSION') throw e2; gone = true; }
            if (gone) {
              results.push({ input: item, type: 'wiki', wikiToken: w.wikiToken, objToken: w.objToken, title: w.title, movedToTrash: true, alreadyTrashed: true, verifiedRemoved: true, taskId: null });
              continue;
            }
            okJson(json, 'wiki del_node');
          }
          const d = json.data || {};
          const entry = { input: item, type: 'wiki', wikiToken: w.wikiToken, objToken: w.objToken, title: w.title, movedToTrash: true, taskId: d?.task_id || null, verifiedRemoved: false };
          results.push(entry);
          verifyQueue.push({ entry, kind: 'wiki', wikiToken: w.wikiToken });
        } else {
          let t = extractAnyToken(item);
          const isFileUrl = /\/file\//.test(String(item));
          const origTokenForCheck = isFileUrl ? extractFileToken(item) : t;
          if (!t) { results.push({ input: item, ok: false, error: '无法提取 token（wiki 链接请带完整 /wiki/ 链接或 --wiki）' }); continue; }
          if (isFileUrl) {
            const info = await resolveObjPathInfo(origTokenForCheck, 12);
            if (info.nodeToken) t = info.nodeToken;
          }
          const { json } = await api('/space/api/explorer/v3/remove/', {
            method: 'POST', body: { tokens: [t], apply: 1 },
            headers: { Referer: `${baseOrigin}/drive/me/` },
          });
          if (json.code !== 0) {
            const info = await resolveObjPathInfo(origTokenForCheck, isFileUrl ? 12 : 0);
            if (info.pathCount === 0) {
              results.push({ input: item, type: 'drive', token: t, movedToTrash: true, alreadyTrashed: true, verifiedRemoved: true, taskId: null });
              continue;
            }
            okJson(json, 'drive remove');
          }
          const d = json.data || {};
          const entry = { input: item, type: 'drive', token: t, movedToTrash: true, taskId: d?.task_id || null, verifiedRemoved: false };
          results.push(entry);
          verifyQueue.push({ entry, kind: 'drive', objToken: origTokenForCheck, objType: isFileUrl ? 12 : 0 });
        }
      }
      for (let round = 0; round < 4; round++) {
        const pending = verifyQueue.filter(q => !q.entry.verifiedRemoved);
        if (!pending.length) break;
        if (round > 0) await new Promise(r => setTimeout(r, 1100));
        for (const q of pending) {
          if (q.kind === 'wiki') {
            try { await wikiResolve(q.wikiToken); } catch { q.entry.verifiedRemoved = true; }
          } else {
            try {
              const info = await resolveObjPathInfo(q.objToken, q.objType);
              if (info.pathCount === 0 || (info.name !== null && info.nodeToken === null)) q.entry.verifiedRemoved = true;
            } catch { q.entry.verifiedRemoved = true; }
          }
        }
      }
      const verifiedCount = results.filter(r => r.verifiedRemoved).length;
      return {
        ok: results.length === raw.length && results.every(r => r.movedToTrash),
        note: '已请求移入飞书回收站（可在回收站恢复；服务端异步执行，verifiedRemoved 表示已读回确认从目录树移除）',
        count: results.length, verifiedCount, verified: verifiedCount === results.length, results,
      };
    }
    throw unknownSub(['ls', 'mkdir', 'rename', 'mv', 'rm']);
  }

  // ---------------- Calendar ----------------
  if (domain === 'calendar') {
    const getPrimaryCal = async () => {
      if (flags['calendar-id'] || flags.calendarId) return String(flags['calendar-id'] || flags.calendarId);
      const r = await imRpc(1000041, Buffer.alloc(0), gwCtx);
      const cal = subF(r.inner, 1) || [];
      const id = strF(cal, 1);
      if (!id) throw new CliError('CALENDAR_NOT_FOUND', '未找到主日历');
      return id;
    };
    const parseEventsFromPull = (buf) => {
      const out = [];
      const seen = new Set();
      const walk = (b, depth) => {
        if (depth > 6 || !b || !b.length) return;
        const f = decodeFields(b);
        const uk = strF(f, 2);
        const st = numF(f, 25), en = numF(f, 27);
        if (st && en && strF(f, 26) && uk && uk.length >= 10) {
          const id = strF(f, 1);
          const key = `${id}|${st}|${uk}`;
          if (!seen.has(key)) {
            seen.add(key);
            const tz = strF(f, 26) || 'Asia/Shanghai';
            out.push({
              eventId: id, uniqueKey: uk, calendarId: strF(f, 4),
              summary: strF(f, 29) || '',
              start: st, end: en, startTime: fmtLocal(st, tz), endTime: fmtLocal(en, tz), timezone: tz,
              rrule: strF(f, 20) || null,
            });
          }
          return;
        }
        for (const x of f) if (x.wt === 2 && x.buf?.length) walk(x.buf, depth + 1);
      };
      walk(buf, 0);
      return out;
    };
    const listCalendarEvents = async (calId, limit = 300) => {
      const r = await imRpc(1002002, pbB(1, Buffer.concat([pbB(1, calId), pbB(2, '0'), pbV(3, Math.min(Math.max(limit, 100), 500))])), gwCtx);
      return parseEventsFromPull(r.innerBuf);
    };

    if (sub === 'create') {
      const title = String(flags.title || posArgs[0] || '').trim();
      const startInput = flags.start || flags.from;
      if (!title || !startInput) throw new CliError('MISSING_ARG', '用法: fls calendar create --title "标题" --start "2026-12-26 14:00" [--end "2026-12-26 15:00"]');
      const startMs = parseTimeStrict(startInput, '开始时间 --start');
      const endRaw = flags.end || flags.to;
      const endMs = endRaw ? parseTimeStrict(endRaw, '结束时间 --end') : startMs + 60 * 60000;
      if (endMs <= startMs) throw new CliError('BAD_TIME', `结束时间必须晚于开始时间（--start ${startInput}，--end ${endRaw}）`);
      const calId = await getPrimaryCal();
      const tz = activeTz;
      const startSec = Math.floor(startMs / 1000), endSec = Math.floor(endMs / 1000);
      const eventObj = Buffer.concat([
        pbB(1, '0'), pbB(2, crypto.randomUUID()), pbV(3, 0),
        pbB(4, calId), pbB(5, calId), pbB(6, calId),
        pbB(7, Buffer.alloc(0)), pbB(8, Buffer.alloc(0)),
        pbV(9, 0), pbV(10, 0), pbV(11, 0), pbV(12, 0),
        pbV(15, 1), pbV(16, -1n), pbV(17, 1), pbV(18, 0),
        pbB(20, Buffer.alloc(0)), pbV(21, 1), pbV(22, 1), pbV(23, 0), pbV(24, 2),
        pbV(25, startSec), pbB(26, tz), pbV(27, endSec), pbB(28, tz),
        pbB(29, title), pbB(30, Buffer.alloc(0)), pbB(31, Buffer.alloc(0)),
        pbB(32, Buffer.from('0a001200250000b4432d0000b443', 'hex')), pbB(34, Buffer.from('0a0010051803', 'hex')), pbV(35, 0), pbV(36, 0),
      ]);
      await imRpc(1002003, pbB(1, eventObj), gwCtx, { retries: 0 });
      let found = null;
      const waits = [150, 450, 900, 1500];
      for (let i = 0; i < waits.length; i++) {
        await new Promise(r => setTimeout(r, waits[i]));
        const evs = await listCalendarEvents(calId, 300);
        found = evs.find(e => e.summary === title && Math.abs(e.start - startSec) <= 2);
        if (found) break;
      }
      return { ok: true, calendarId: calId, event: found || { summary: title, start: startSec, end: endSec, startTime: fmtLocal(startSec, tz), endTime: fmtLocal(endSec, tz), timezone: tz }, verified: !!found };
    }
    if (sub === 'delete' || sub === 'rm') {
      const idArg = String(flags.id || posArgs[0] || '').trim();
      const titleArg = flags.title ? String(flags.title) : null;
      if (!idArg && !titleArg) throw new CliError('MISSING_ARG', '请提供日程 eventId（推荐先 fls calendar list 获取）或 --title 精确标题');
      const calId = await getPrimaryCal();
      const evs = await listCalendarEvents(calId, 400);
      let matches = [];
      if (idArg) matches = evs.filter(e => e.eventId === idArg || e.uniqueKey === idArg);
      else {
        matches = evs.filter(e => e.summary === titleArg);
        if (flags.from || flags.start) {
          const fromMs = parseTimeStrict(flags.from || flags.start, '过滤起始时间 --from');
          const toMs = parseTimeStrict(flags.to, '过滤结束时间 --to', { endOfDay: true });
          matches = matches.filter(e => e.start * 1000 >= fromMs - 1000 && (!toMs || e.start * 1000 <= toMs + 1000));
        }
        if (matches.length > 1) {
          throw new CliError('AMBIGUOUS_EVENT', `匹配到 ${matches.length} 个同名日程，拒绝盲删，请用 eventId 指定`, { candidates: matches.map(e => ({ eventId: e.eventId, summary: e.summary, startTime: e.startTime })) });
        }
      }
      if (!matches.length) return { ok: false, deleted: 0, message: '未找到匹配的未删除日程（可能已删除或不在同步窗口内）' };
      const results = [];
      for (const ev of matches) {
        await imRpc(1002005, Buffer.concat([pbB(1, calId), pbB(2, ev.uniqueKey), pbV(3, 0), pbV(4, 0), pbV(5, ev.start)]), gwCtx, { retries: 1 });
        results.push({ eventId: ev.eventId, summary: ev.summary, startTime: ev.startTime });
        await new Promise(r => setTimeout(r, 400));
      }
      await new Promise(r => setTimeout(r, 1500));
      const after = await listCalendarEvents(calId, 400);
      const remaining = results.filter(r => after.some(e => e.eventId === r.eventId && e.startTime === r.startTime));
      return { ok: remaining.length === 0, deleted: results.length - remaining.length, deletedEvents: results, verifiedGone: results.length - remaining.length };
    }
    if (sub && sub !== 'list') throw unknownSub(['list', 'create', 'delete']);
    // default: list
    const calId = await getPrimaryCal();
    const now = Date.now();
    const fromMs = (flags.from !== undefined && flags.from !== '' ? parseTimeStrict(flags.from, '起始时间 --from') : null) ?? (now - 7 * 86400000);
    const toMs = (flags.to !== undefined && flags.to !== '' ? parseTimeStrict(flags.to, '结束时间 --to', { endOfDay: true }) : null) ?? (now + 14 * 86400000);
    const all = await listCalendarEvents(calId, Number(flags.scan || 300));
    const list = all
      .filter(e => e.end * 1000 >= fromMs && e.start * 1000 <= toMs)
      .sort((a, b) => a.start - b.start)
      .slice(0, Number(flags.limit || 100))
      .map(e => ({ ...e, startIso: new Date(e.start * 1000).toISOString(), endIso: new Date(e.end * 1000).toISOString() }));
    return { ok: true, calendarId: calId, count: list.length, from: fmtLocal(Math.floor(fromMs / 1000)), to: fmtLocal(Math.floor(toMs / 1000)), events: list };
  }

  // ---------------- Task (Todo) ----------------
  if (domain === 'task' || domain === 'todo') {
    const parseTodo = (f) => {
      const due = numF(f, 10);
      const comp = numF(f, 15);
      const del = numF(f, 16);
      return {
        guid: strF(f, 1), summary: strF(f, 2) || '', description: strF(f, 3) || '',
        dueMs: due ? (due < 1e11 ? due * 1000 : due) : null,
        dueTime: due ? fmtLocal(due) : null,
        completed: !!(comp && comp > 0),
        completedTime: comp ? fmtLocal(comp) : null,
        deleted: !!(del && del > 0),
        createTime: fmtLocal(numF(f, 19)),
      };
    };
    const mgetTodos = async (guids) => {
      const out = [];
      const arr = [...new Set(guids)].filter(Boolean);
      for (let i = 0; i < arr.length; i += 50) {
        const r = await imRpc(1050007, Buffer.concat(arr.slice(i, i + 50).map(g => pbB(1, String(g)))), gwCtx);
        for (const m of r.inner.filter(x => x.f === 1 && x.buf)) {
          const ef = decodeFields(m.buf);
          const tb = ef.find(e => e.f === 2 && e.wt === 2)?.buf;
          if (tb) out.push(parseTodo(decodeFields(tb)));
        }
      }
      return out;
    };
    const getOwnedContainerGuid = async () => {
      const rc = await imRpc(1050400, Buffer.concat([pbV(1, 1), pbV(1, 2), pbV(1, 3)]), gwCtx);
      const map = {};
      for (const x of rc.inner.filter(x => x.f === 1 && x.buf)) {
        const cf = decodeFields(x.buf);
        map[strF(cf, 4)] = strF(cf, 1);
      }
      return { owned: map['__container_owned_tasks'], all: map['__container_all_tasks'], created: map['__container_created_tasks'], map };
    };
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const collectUuids = (buf, depth, acc) => {
      if (depth > 10 || !buf || !buf.length) return;
      for (const f of decodeFields(buf)) {
        if (f.wt !== 2 || !f.buf.length || f.buf.length > 200) continue;
        const s = f.buf.toString('utf8');
        if (uuidRe.test(s)) { acc.add(s); continue; }
        collectUuids(f.buf, depth + 1, acc);
      }
    };

    if (sub === 'create') {
      const title = String(flags.title || posArgs[0] || '').trim();
      if (!title) throw new CliError('MISSING_ARG', '请用 --title 指定任务标题');
      const uid = await getUserId();
      const assignees = flags.assignees ? String(flags.assignees).split(',').map(s => s.trim()).filter(Boolean) : [String(uid)];
      const { owned } = await getOwnedContainerGuid();
      const dueInput = flags.due || flags['due-time'];
      const dueMs = dueInput ? parseTimeStrict(dueInput, '截止时间 --due') : null;
      const makeRC = (text) => {
        const el = Buffer.concat([pbV(1, 1), pbB(3, pbB(1, text))]);
        const elems = pbB(1, Buffer.concat([pbB(1, '0'), pbB(2, el)]));
        return Buffer.concat([pbB(1, Buffer.concat([pbB(1, '0'), pbB(2, text), pbB(3, elems)])), pbB(100, text)]);
      };
      const guid = crypto.randomUUID();
      const parts = [
        pbB(1, guid), pbB(2, makeRC(title)),
        ...assignees.map(a => pbB(8, Buffer.concat([pbB(1, a), pbV(2, 1)]))),
        pbV(10, 1), pbV(16, 1),
      ];
      if (dueMs) parts.splice(2, 0, pbV(6, BigInt(dueMs)));
      if (owned) parts.push(pbB(17, pbB(1, owned)));
      const rc = await imRpc(1050030, pbB(1, Buffer.concat(parts)), gwCtx, { retries: 0 });
      const success = numF(rc.inner, 1);
      if (success !== 1) {
        const failBuf = rc.inner.find(x => x.f === 2)?.buf;
        const preview = failBuf ? failBuf.toString('utf8').replace(/[^\x20-\x7e\u4e00-\u9fa5]/g, '.').slice(0, 200) : '';
        throw new CliError('TASK_CREATE_FAILED', `创建任务失败 (success=${success}): ${preview}`);
      }
      await new Promise(r => setTimeout(r, 800));
      const back = await mgetTodos([guid]);
      const task = back[0] || null;
      return { ok: true, task: task || { guid, summary: title }, guid, verified: !!(task && task.summary === title) };
    }
    if (sub === 'done' || sub === 'complete' || sub === 'undone' || sub === 'uncomplete') {
      const guids = (posArgs.length ? posArgs.join(',') : String(flags.guid || flags.id || '')).split(',').map(s => s.trim()).filter(Boolean);
      if (!guids.length) throw new CliError('MISSING_ARG', '请提供任务 guid（用 fls task list 获取）');
      const isDone = sub === 'done' || sub === 'complete';
      for (const g of guids) await imRpc(1050103, Buffer.concat([pbB(1, g), pbV(2, isDone ? 1 : 0)]), gwCtx, { retries: 1 });
      await new Promise(r => setTimeout(r, 800));
      const back = await mgetTodos(guids);
      const results = guids.map(g => {
        const t = back.find(x => x.guid === g);
        return { guid: g, completed: t ? t.completed : null, verified: t ? (t.completed === isDone) : false, task: t };
      });
      return { ok: results.every(r => r.verified), action: isDone ? 'done' : 'undone', results };
    }
    if (sub === 'rm' || sub === 'delete') {
      const guids = (posArgs.length ? posArgs.join(',') : String(flags.guid || flags.id || '')).split(',').map(s => s.trim()).filter(Boolean);
      if (!guids.length) throw new CliError('MISSING_ARG', '请提供要删除的任务 guid（可逗号分隔多个）');
      await imRpc(1050101, Buffer.concat(guids.map(g => pbB(1, g))), gwCtx, { retries: 1 });
      await new Promise(r => setTimeout(r, 1000));
      const back = await mgetTodos(guids);
      const results = guids.map(g => {
        const t = back.find(x => x.guid === g);
        const deleted = t ? t.deleted : true;
        return { guid: g, deleted };
      });
      return { ok: results.every(r => r.deleted), deletedCount: results.filter(r => r.deleted).length, results };
    }
    if (sub && sub !== 'list') throw unknownSub(['list', 'create', 'done', 'undone', 'rm']);
    // default list
    const { owned } = await getOwnedContainerGuid();
    const targetContainer = String(flags.container || owned || '');
    if (!targetContainer) throw new CliError('TASK_CONTAINER_MISSING', '未找到任务容器 guid');
    const rG = await imRpc(1051103, Buffer.concat([pbB(1, targetContainer), pbV(7, 0), pbV(8, 100), pbB(5, activeTz.includes('/') ? activeTz : 'Asia/Shanghai'), pbV(10, 1)]), gwCtx);
    const uuids = new Set();
    collectUuids(rG.innerBuf, 0, uuids);
    const all = await mgetTodos([...uuids]);
    const includeDone = !!(flags.all || flags['include-completed']);
    const q = flags.query ? String(flags.query).toLowerCase() : null;
    let tasks = all.filter(t => !t.deleted && t.summary && (includeDone || !t.completed));
    if (q) tasks = tasks.filter(t => t.summary.toLowerCase().includes(q));
    tasks.sort((a, b) => String(b.createTime || '').localeCompare(String(a.createTime || '')));
    const limit = Math.max(1, Math.min(Number(flags.limit || 50), 500));
    return { ok: true, containerGuid: targetContainer, count: Math.min(tasks.length, limit), tasks: tasks.slice(0, limit) };
  }

  throw new CliError('UNKNOWN_CMD', `未知子命令: ${domain} ${sub || ''}`.trim(), { hint: '运行 fls --help 查看支持命令' });
}
