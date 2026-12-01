import {ACTIVITY_1022, STATIC, Stop, Client, tenant, identity, activity,
  jsonRequest, ok, runSignin} from './callmeye.mjs';

const count = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value)) &&
  Number.isSafeInteger(Number(value)) && Number(value) >= 0;

export async function read1022State(client, log, fetchImpl = fetch, h5Gold = null) {
  const wallet = await client.call('/aospay/virtual_currency_user_wallet');
  // /mall-api/aospay/virtual_currency_user_wallet returns data: [] for accounts
  // whose App wallet is not opened (aosbase/user_check_appwalletopen -> is_open:0).
  // H5 gold is carried by /aosbase/user_info (user.gold), not by this mall wallet.
  const walletEmpty = Array.isArray(wallet) && wallet.length === 0;
  if (!walletEmpty && !count(wallet?.balance)) throw new Stop('1022 金币钱包余额格式异常。');
  if (walletEmpty) {
    log(`商城钱包未开通或暂无数据（空列表）；H5 金币以 user_info.gold 为准：${h5Gold ?? '未取得'}。`);
  } else {
    log(`1022 共用金币钱包余额：${Number(wallet.balance)}。不将其他活动的余额变化算作本活动奖励。`);
  }
  // Auxiliary read-only diagnostics are inspect-only: a broken endpoint (e.g. a
  // server-side 500 on act_record) must be reported instead of aborting the run.
  // Login/identity failures still stop immediately.
  const issues = [];
  const probe = async (path, data = {}) => {
    try { await client.call(path,data); }
    catch (error) {
      if (!(error instanceof Stop) || /登录失效|重新认证/.test(error.message)) throw error;
      issues.push(`${path}：${error.message}`);
    }
  };
  await probe('/aoslottery/ac_lottery_times',{id:ACTIVITY_1022.lotteryId});
  await probe('/aoslottery/act_user',{id:ACTIVITY_1022.lotteryId});
  await probe('/aoslottery/act_record',{id:ACTIVITY_1022.lotteryId,offset:0,count:20});
  await probe('/aoslottery/record_code_detail',{id:ACTIVITY_1022.lotteryId});
  await probe('/aosbase/withdraw_getconfig');
  // Withdrawal activity identity is a core invariant, not a diagnostic: keep it strict.
  const withdrawal = ok(await jsonRequest(
    `${STATIC}/static_3/aosbasemodule/_withdrawal_ac_detail/${ACTIVITY_1022.withdrawalId}.json`,{},fetchImpl),'加载提现活动');
  if (Number(withdrawal?.id) !== ACTIVITY_1022.withdrawalId ||
      (withdrawal.t_id !== undefined && Number(withdrawal.t_id) !== 59)) {
    throw new Stop('1022 提现活动身份或租户异常。');
  }
  await probe('/aospay/virtual_currency_user_bill');
  await probe('/aosbase/withdraw_show');
  if (issues.length) {
    log(`1022 附加只读接口有 ${issues.length} 项异常，已记录但不再中断检查：`);
    for (const issue of issues) log(`  - ${issue}`);
  } else {
    log('1022 抽奖次数、参与/中奖记录、核销码接口、金币流水和提现规则/记录已查询；不输出核销码，不执行抽奖或提现。');
  }
  return {balance:walletEmpty ? (h5Gold ?? null) : Number(wallet.balance),issues};
}

export async function run1022(config, deps = {}) {
  if (config.activity !== '1022') throw new Stop('1022 执行器拒绝其他活动配置。');
  const log = deps.log || console.log, fetchImpl = deps.fetch || fetch;
  const settings = await tenant(fetchImpl);
  const client = deps.client || new Client(config,settings,fetchImpl);
  await client.initDevice();
  const rawUser = await client.call('/aosbase/user_info');
  const user = identity(rawUser,config.userId);
  log(`1022 测试账号验证通过：${user.user_id}；当前金币 ${user.gold}。`);
  const detail = await activity(fetchImpl,'1022');
  const signin = await runSignin(client,config,rawUser,detail,deps);
  // A confirmed (or already recorded) signin is final; diagnostics are inspect-only.
  if (config.mode === 'signin') return {signin,balance:signin.after ?? user.gold};
  const state = await read1022State(client,log,fetchImpl,user.gold);
  return {signin,...state};
}
