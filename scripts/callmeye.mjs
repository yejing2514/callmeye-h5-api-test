import {createHash, randomUUID} from 'node:crypto';
import {appendFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';

export const API = 'https://ya.iyunxh.com/api';
// aospay/* lives on the mall gateway, not on /api. Sending it to /api makes the
// gateway answer 1007 URI_NOT_FOUND regardless of token, account or wallet state.
export const MALL = 'https://ya.iyunxh.com/mall-api';
export const MALL_PATHS = Object.freeze(new Set([
  '/aospay/virtual_currency_user_wallet',
  '/aospay/virtual_currency_user_bill',
  '/aospay/virtual_currency_user_bill_stat',
  '/aospay/virtual_currency_card_bind'
]));
export const STATIC = 'https://static2-ya.iyunxh.com/api';
export const PAGE = 'https://linping.y-h5.iyunxh.com/module-page/home/home?id=621';
export const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 YUNXH-YDAPP/1.0';
export const MAX_WAIT_MINUTES = 200;
export const CHECKPOINT_INTERVAL_MS = 60000;
export const ACTIVITY_1022 = Object.freeze({
  pageId:'1022', signinId:10609054, lotteryId:'a13d10304994b98ae3de08', withdrawalId:13109567
});
const EXPECTED_USER = 19426008;
const EXPECTED_TENANT = 59;
const MD5 = value => createHash('md5').update(value).digest('hex');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Stop extends Error {
  constructor(message) { super(message); this.name = 'Stop'; }
}

// Never include remote response bodies/messages, credentials or session IDs in logs.
export function safeCode(code) {
  const value = String(code);
  return /^-?\d{1,8}$/.test(value) ? value : 'unknown';
}

export function decodeObject(value, base64 = false) {
  try {
    if (typeof value === 'string') value = JSON.parse(base64 ? Buffer.from(value, 'base64').toString('utf8') : value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Stop('配置格式无法识别；停止，不猜测请求参数。'); }
}

export function configFrom(env) {
  const pageId = env.LINPING_ACTIVITY || '621';
  if (!['621','1022'].includes(pageId)) throw new Stop('LINPING_ACTIVITY 只能是 621 或 1022。');
  const token = env.LINPING_TOKEN?.trim();
  if (!token || /[\r\n]/.test(token)) throw new Stop('请先在 GitHub Secrets 配置 LINPING_TOKEN（仅 Token 本身）。');
  const mode = env.MODE || 'inspect';
  if (!['inspect', 'signin'].includes(mode)) throw new Stop('MODE 只能是 inspect 或 signin。');
  const maxWait = Number(env.MAX_WAIT_MINUTES || MAX_WAIT_MINUTES);
  if (!Number.isInteger(maxWait) || maxWait < 0 || maxWait > MAX_WAIT_MINUTES) throw new Stop(`等待上限必须为 0～${MAX_WAIT_MINUTES} 分钟。`);
  const device = env.LINPING_DEVICE_ID?.trim();
  if (device && !/^[\w-]{1,128}$/.test(device)) throw new Stop('LINPING_DEVICE_ID 格式不正确。');
  const userId = expectedUserId(env.LINPING_USER_ID === undefined ? EXPECTED_USER : env.LINPING_USER_ID);
  const config = {token, mode, maxWait, device, userId};
  if (pageId === '1022') {
    config.activity = pageId;
    // Separate test clients even when both workflows reuse the same accounts.
    config.device = createHash('sha256').update(`linping-h5-api-test:1022:${userId}:${device || ''}`).digest('hex').slice(0,32);
  }
  return config;
}

export function expectedUserId(value = EXPECTED_USER) {
  if (!['string','number'].includes(typeof value) || String(value).trim() !== String(value) ||
      !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Stop('预期账号 ID 必须为正的安全整数。');
  }
  return Number(value);
}

// Observed H5 token envelope: 32 hexadecimal characters + Base64 query string.
// Decoding is NOT signature verification. user_info must confirm these claims
// before creating a stay session, and again immediately before reward submission.
export function tokenIdentity(token) {
  const invalid = () => new Stop('无法从 Token 识别用户和租户；请提供完整 H5 Access-Token，或使用原 user_id 显式配置。不会猜测账号。');
  if (typeof token !== 'string' || token.length > 16384) throw invalid();
  const match = /^[a-f\d]{32}([A-Za-z0-9+/]+={0,2})$/i.exec(token.trim());
  if (!match) throw invalid();
  let params;
  try {
    const bytes = Buffer.from(match[1], 'base64');
    const canonical = bytes.toString('base64');
    if (match[1].includes('=') ? canonical !== match[1] : canonical.replace(/=+$/,'') !== match[1]) throw invalid();
    const query = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
    params = new URLSearchParams(query);
  } catch { throw invalid(); }
  const field = name => {
    const values = params.getAll(`data[${name}]`);
    if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0]) || values[0].trim() !== values[0]) throw invalid();
    return expectedUserId(values[0]);
  };
  const userId = field('user_id'), tenantId = field('t_id'), tenantIdIn = field('t_id_in');
  if (tenantId !== EXPECTED_TENANT || tenantIdIn !== EXPECTED_TENANT) {
    throw new Stop('Token 租户与测试租户不一致；未发送请求。');
  }
  return {userId, tenantId, tenantIdIn};
}

// A stable TEST CLIENT identifier, not the App's physical device ID, not a
// credential and not a device-policy bypass. Token renewal keeps the same ID.
export function testDeviceId(userId) {
  return createHash('sha256').update(`linping-h5-api-test:device:v1:59:${expectedUserId(userId)}`).digest('hex').slice(0,32);
}

export function signature(appid, appkey, now = Date.now(), nonce = randomUUID().replaceAll('-', '')) {
  if (appid !== 'linping' || typeof appkey !== 'string' || !appkey) throw new Stop('租户签名配置不符合预期。');
  const even = [], odd = [];
  for (let i = 0; i < appkey.length; i++) (i % 2 ? odd : even).push(appkey[i]);
  const key = MD5(even.join('') + odd.join(''));
  return [appid, nonce, now, MD5(appid + nonce + now + key)].join(';');
}

export function identity(data, expected = EXPECTED_USER) {
  expected = expectedUserId(expected);
  if (Number(data?.id) !== expected || Number(data?.user_id ?? data?.id) !== expected || Number(data?.t_id) !== EXPECTED_TENANT) {
    throw new Stop('账号或租户与预期测试账号不一致；停止，避免操作其他账号。');
  }
  if (!Number.isSafeInteger(Number(data.gold)) || Number(data.gold) < 0) throw new Stop('金币余额格式异常。');
  return {user_id:expected, gold:Number(data.gold)};
}

export async function jsonRequest(url, options = {}, fetchImpl = fetch) {
  const target = new URL(url);
  const allowedOrigins = [new URL(API).origin, new URL(MALL).origin, new URL(STATIC).origin];
  const mallPrefix = new URL(MALL).pathname; // '/mall-api'
  const apiPrefix = new URL(API).pathname;   // '/api'
  const isApi = target.pathname.startsWith(apiPrefix + '/');
  const isMall = target.pathname.startsWith(mallPrefix + '/');
  const rest = isApi ? target.pathname.slice(apiPrefix.length)
    : isMall ? target.pathname.slice(mallPrefix.length) : null;
  // Fail closed: a mall path must use /mall-api, every other path must use /api.
  // This turns a misrouted wallet call into a local stop instead of gateway 1007.
  const routed = rest !== null && (MALL_PATHS.has(rest)
    ? isMall && target.origin === new URL(MALL).origin : isApi);
  if (!allowedOrigins.includes(target.origin) || !routed || target.username || target.password) {
    throw new Stop('拒绝向非预期地址发送请求。');
  }
  let response;
  try {
    response = await fetchImpl(url, {...options, redirect:'error', signal:AbortSignal.timeout(20000)});
  } catch { throw new Stop('网络请求失败或超时；不自动重试。若发生在签到提交阶段，请先人工核对签到记录。'); }
  if ([401,403].includes(response.status)) throw new Stop('请求被拒绝：可能是 Token、签名或环境校验；停止，不重试登录。');
  if (!response.ok) throw new Stop(`HTTP ${response.status}；停止，不自动重试。`);
  let result;
  try { result = await response.json(); } catch { throw new Stop('接口未返回可识别的 JSON。'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Stop('接口响应格式异常。');
  return result;
}

export function ok(result, label) {
  if (['1001','1002'].includes(String(result.code))) throw new Stop('登录失效或需要重新认证：请从 App 重新取得 H5 Token，更新 LINPING_TOKEN 或 LINPING_ACCOUNTS 中本账号的 token 后重跑。');
  if (String(result.code) !== '0') throw new Stop(`${label}未成功，业务码 ${safeCode(result.code)}。原始响应未记录。`);
  return result.data;
}

export async function tenant(fetchImpl = fetch) {
  const r = await jsonRequest(`${STATIC}/aosbase/_auth_h5init/linping.json`, {}, fetchImpl);
  const data = ok(r, '加载租户');
  const settings = decodeObject(data, typeof data === 'string');
  if (settings.appid !== 'linping' || Number(settings.t_id) !== EXPECTED_TENANT || Number(settings.t_id_in) !== EXPECTED_TENANT || !settings.appkey) {
    throw new Stop('租户配置发生变化；停止。');
  }
  return settings;
}

export class Client {
  constructor(config, settings, fetchImpl = fetch) {
    this.config = config; this.settings = settings; this.fetchImpl = fetchImpl;
    this.page = config.activity === '1022' ? PAGE.replace('id=621','id=1022') : PAGE;
    this.deviceToken = null;
  }
  async initDevice() {
    this.deviceToken = null;
    const headers = {'Access-T-Id':'59','Access-T-Id-In':'59','Access-Api-Unique-Token':'1',
      'Access-Api-Dt':this.config.device || randomUUID(), 'User-Agent':UA,
      'Origin':new URL(this.page).origin, 'Referer':this.page};
    const value = ok(await jsonRequest(`${API}/aosbase/_auth_dt`, {headers}, this.fetchImpl), '设备会话初始化');
    if (typeof value !== 'string' || value.length < 64) throw new Stop('设备会话格式发生变化；停止。');
    // Same extraction as the H5 filterDeviceToken(). Not an App credential refresh.
    const deviceToken = value.slice(32, 68);
    if (![32,36].includes(deviceToken.length) || !/^[\w-]+$/.test(deviceToken)) {
      throw new Stop('设备会话格式发生变化；停止。');
    }
    this.deviceToken = deviceToken;
  }
  async call(path, data = {}, method = 'GET') {
    const allowed = new Set(['/aosbase/user_info','/aossignin/user_times','/aossignin/stay_session',
      '/aossignin/stay_session/checkpoint','/aossignin/stay_session/status','/aossignin/ac_sub']);
    const extra = new Map([
      ['/aossignin/stay_session/recover','POST'],
      ['/aoslottery/ac_lottery_times','GET'], ['/aoslottery/act_user','GET'],
      ['/aoslottery/act_record','GET'], ['/aoslottery/record_code_detail','GET'],
      ['/aospay/virtual_currency_user_wallet','GET'],
      ['/aosbase/withdraw_getconfig','GET'], ['/aospay/virtual_currency_user_bill','GET'],
      ['/aosbase/withdraw_show','GET']
    ]);
    if ((!allowed.has(path) && !(this.config.activity === '1022' && extra.get(path) === method)) ||
        !['GET','POST'].includes(method)) throw new Stop('拒绝未列入测试范围的接口。');
    if (!this.deviceToken) throw new Stop('设备会话尚未初始化。');
    const headers = {'Access-Token':this.config.token, 'Access-User-Id':String(expectedUserId(this.config.userId)),
      'Access-T-Id':'59', 'Access-T-Id-In':'59', 'Access-Api-Unique-Token':'1',
      'Access-Wxclient-Type':'wx_app', 'Access-Api-Signature':signature(this.settings.appid,this.settings.appkey),
      'Access-Api-Dt':this.deviceToken, 'User-Agent':UA, 'Origin':new URL(this.page).origin, 'Referer':this.page};
    if (this.config.activity === '1022') headers.token = this.config.token;
    const url = new URL((MALL_PATHS.has(path) ? MALL : API) + path);
    const options = {method, headers};
    if (method === 'GET') for (const [key,value] of Object.entries(data)) url.searchParams.set(key,String(value));
    else { headers['Content-Type']='application/json'; options.body=JSON.stringify(data); }
    return ok(await jsonRequest(url.href,options,this.fetchImpl), path === '/aossignin/ac_sub' ? '签到提交' : '接口请求');
  }
}

export function activityFromPage(data) {
  let content;
  try { content=typeof data?.content==='string'?JSON.parse(data.content):data?.content; }
  catch { throw new Stop('页面组件配置无法解析。'); }
  if (!Array.isArray(content)) throw new Stop('页面组件配置格式异常。');
  const signins=content.filter(item=>item.type==='signin');
  const id=Number(signins[0]?.attr?.id);
  if (signins.length !== 1 || !Number.isSafeInteger(id) || id<=0) throw new Stop('未找到唯一签到活动，停止以免选错。');
  return id;
}

export async function activity(fetchImpl = fetch, pageId = '621') {
  if (pageId === '1022') {
    const id = ACTIVITY_1022.signinId;
    const detail = ok(await jsonRequest(`${STATIC}/static_3/aossignin/_ac_detail/${id}.json`,{},fetchImpl),'加载活动');
    if (Number(detail?.id) !== id || (detail.t_id !== undefined && Number(detail.t_id) !== EXPECTED_TENANT)) {
      throw new Stop('1022 活动身份或租户异常。');
    }
    return {...detail, id, rule:decodeObject(detail.rule), other_set:decodeObject(detail.other_set)};
  }
  if (pageId !== '621') throw new Stop('未知活动；停止。');
  const page=ok(await jsonRequest(`${STATIC}/cms/page_getattr/621.json`,{},fetchImpl),'加载页面');
  const id=activityFromPage(page);
  const detail=ok(await jsonRequest(`${STATIC}/static_3/aossignin/_ac_detail/${id}.json`,{},fetchImpl),'加载活动');
  if (Number(detail?.id)!==id || Number(detail?.t_id)!==EXPECTED_TENANT) throw new Stop('活动身份或租户异常。');
  return {...detail, id, rule:decodeObject(detail.rule), other_set:decodeObject(detail.other_set)};
}

export function checkAccess(detail, user, now = Date.now()) {
  const start=Number(detail.start_time)*1000, end=Number(detail.end_time)*1000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || now<start || now>end) throw new Stop('活动不在有效期内。');
  const limit=detail.rule.submit_limit, cheat=detail.rule.prevent_cheat, area=cheat?.area_limit;
  if (!limit || !cheat || !area) throw new Stop('活动限制配置不完整；停止。');
  if (Number(limit.open_userinfo_collect) || Number(cheat.verif_code) || Number(cheat.is_open_ydsafe) ||
      Number(cheat.is_open_password) || Number(cheat.is_open_blacklist) || Number(cheat.is_open_whitelist) ||
      Number(limit.open_black) || ['ip_limit','location_limit','phone_limit','geometry_limit'].some(key=>Number(area[key])) ||
      Number(detail.other_set.is_bind_app) || (Number(cheat.is_open_phone_verify) && !Number(user.phone_verify))) {
    throw new Stop('活动包含额外验证条件；本测试器不代填定位、不解验证码、不绕过限制，请在原 App 完成。');
  }
}

export function checkRule(detail, user, now = Date.now()) {
  checkAccess(detail,user,now);
  const limit=detail.rule.submit_limit;
  if (Number(limit.open_stay_time)!==1 || !Number.isFinite(Number(limit.stay_time)) || Number(limit.stay_time)<=0) {
    throw new Stop('停留规则与本测试器预期不符；停止。');
  }
}

export function checkWaitBudget(detail, maxWait) {
  const requiredMs = Number(detail?.rule?.submit_limit?.stay_time) * 1000;
  if (!Number.isSafeInteger(requiredMs) || requiredMs <= 0) throw new Stop('停留规则时长异常；停止。');
  if (!Number.isInteger(maxWait) || maxWait < 0 || maxWait * 60000 < requiredMs) {
    throw new Stop(`等待上限不足：服务端要求至少 ${Math.ceil(requiredMs / 60000)} 分钟；不会创建注定无法完成的停留会话。`);
  }
  return requiredMs;
}

export function signed(data) {
  const value = data?.day_remain;
  if (value === undefined || value === null || value === '' || !Number.isSafeInteger(Number(value)) || Number(value)<0) throw new Stop('今日签到状态无法确认；停止。');
  return Number(value)>0;
}

export function session(value, previous) {
  if (!value || typeof value.session_id!=='string' || !value.session_id || value.session_id.length>64 ||
      !['waiting','eligible','closed','expired'].includes(value.status)) throw new Stop('停留会话格式不符合 H5 协议。');
  for (const key of ['required_ms','credited_ms','remaining_ms','server_now_ms','started_at_ms','settled_until_ms','expires_at_ms']) {
    if (!Number.isSafeInteger(value[key]) || value[key]<0) throw new Stop('停留时长字段异常。');
  }
  if (value.credited_ms>value.required_ms || value.remaining_ms!==value.required_ms-value.credited_ms ||
      value.started_at_ms>value.settled_until_ms || value.settled_until_ms>value.server_now_ms ||
      value.expires_at_ms<value.started_at_ms || (value.status==='waiting' && value.remaining_ms<=0) ||
      (value.status==='eligible' && value.remaining_ms!==0) ||
      (previous && (previous.session_id!==value.session_id || value.server_now_ms<previous.server_now_ms))) {
    throw new Stop('停留会话校验失败；停止，不根据本地倒计时提交。');
  }
  if (['closed','expired'].includes(value.status)) throw new Stop('停留会话已关闭或过期；本次停止，不自动重建。');
  return value;
}

export async function eligible(client, id, maxWait, log, deps = {}) {
  const sleep=deps.sleep||wait, clock=deps.clock||(()=>performance.now());
  const started=clock(), deadline=started+maxWait*60000;
  let current=session(await client.call('/aossignin/stay_session',{activity_id:id,page_instance_id:randomUUID()},'POST'));
  const checkpoint=async()=>{
    current=session(await client.call('/aossignin/stay_session/checkpoint',{
      activity_id:id,session_id:current.session_id,operation:'checkpoint'},'POST'),current);
    log(`服务端进度：${Math.floor(current.credited_ms/1000)}/${Math.ceil(current.required_ms/1000)} 秒，剩余 ${Math.ceil(current.remaining_ms/1000)} 秒。`);
  };
  await checkpoint();
  while(current.status!=='eligible') {
    const budget=deadline-clock();
    if (budget<=0) throw new Stop('达到本次等待上限，但服务端尚未确认达标；未提交签到。不跨运行伪造或补报停留时长。');
    // An actual running process waits. Never send a claimed elapsed duration.
    await sleep(Math.min(CHECKPOINT_INTERVAL_MS, Math.max(1000,current.remaining_ms),budget));
    await checkpoint();
  }
  return current;
}

export async function submitOnce(client, id, current, log, expected = EXPECTED_USER) {
  if (signed(await client.call('/aossignin/user_times',{activity_id:id}))) {
    log('今日已有签到记录，本次不重复提交。'); return {already:true};
  }
  const user=await client.call('/aosbase/user_info'); identity(user,expected);
  const fresh=session(await client.call('/aossignin/stay_session/checkpoint',{
    activity_id:id,session_id:current.session_id,operation:'checkpoint'},'POST'),current);
  if (fresh.status!=='eligible' || fresh.server_now_ms>=fresh.expires_at_ms) throw new Stop('提交前服务端资格尚未达标或已到期；未提交。');
  const before=identity(user,expected).gold;
  // Exactly one mutation attempt. A timeout or rejection is NEVER retried.
  await client.call('/aossignin/ac_sub',{id,stay_session_id:fresh.session_id,
    afs_tokenid:'',collect_info:'',longitude:0,latitude:0},'POST');
  log('签到接口返回成功；正在核对今日记录和余额（不再提交）。');
  const confirmed=signed(await client.call('/aossignin/user_times',{activity_id:id}));
  const after=identity(await client.call('/aosbase/user_info'),expected).gold;
  if (!confirmed) throw new Stop('签到接口返回成功，但今日记录尚未确认；请人工核对，勿立即重跑。');
  log(`今日签到记录已确认。金币：${before} → ${after}，变化 ${after-before}。余额变化不单独作为签到成功证据。`);
  return {confirmed,before,after};
}

export async function runSignin(client, config, rawUser, detail, deps = {}) {
  const log=deps.log||console.log, fetchImpl=deps.fetch||fetch;
  log(`页面 ${config.activity || '621'} 对应签到活动 ${detail.id}；停留规则 ${Number(detail.rule.submit_limit?.stay_time)||0} 秒。`);
  if (signed(await client.call('/aossignin/user_times',{activity_id:detail.id}))) { log('今日已签到，未创建新会话，也未重复提交。'); return {already:true}; }
  if (config.mode==='inspect') { log('检查完成。inspect 不创建停留会话，不提交签到。选择 signin 才会真实等待并尝试签到。'); return {inspect:true}; }
  checkRule(detail,rawUser);
  checkWaitBudget(detail,config.maxWait);
  const current=await eligible(client,detail.id,config.maxWait,log,deps);
  const latest=await activity(fetchImpl,config.activity);
  if (latest.id!==detail.id) throw new Stop('等待期间页面活动发生变化；停止。');
  const latestUser=await client.call('/aosbase/user_info');
  identity(latestUser,config.userId);
  checkRule(latest,latestUser);
  return await submitOnce(client,detail.id,current,log,config.userId);
}

export async function run(config, deps = {}) {
  if (config.activity === '1022') {
    const {run1022} = await import('./activity-1022.mjs');
    return await run1022(config,deps);
  }
  const log=deps.log||console.log, fetchImpl=deps.fetch||fetch;
  const settings=await tenant(fetchImpl);
  const client=deps.client||new Client(config,settings,fetchImpl);
  await client.initDevice();
  const rawUser=await client.call('/aosbase/user_info');
  const user=identity(rawUser,config.userId);
  log(`测试账号验证通过：${user.user_id}；当前金币 ${user.gold}。`);
  const detail=await activity(fetchImpl);
  return await runSignin(client,config,rawUser,detail,deps);
}

async function main() {
  const lines=[];
  const log=message=>{console.log(message);lines.push(message);};
  try { await run(configFrom(process.env),{log}); }
  catch (error) {
    log(error instanceof Stop ? error.message : '发生未预期错误；为防止凭证泄露不输出原始异常。请先人工核对签到记录。');
    process.exitCode=1;
  } finally {
    if (process.env.GITHUB_STEP_SUMMARY) {
      // Every message above is generated locally, with only validated numeric fields.
      await appendFile(process.env.GITHUB_STEP_SUMMARY,'## 测试结果\n\n'+lines.map(x=>'- '+x).join('\n')+'\n');
    }
  }
}

if (typeof process !== 'undefined' && process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await main();
