// СООБЩЕНИЯ СТОРОЖА СЕЙФОВ — СЛОВАМИ И НА ТРЁХ ЯЗЫКАХ (компьютер и телефон).
//
// Сторож (vault_service.js, watchAll) возвращает события: чужой вывод отменён, отмен больше нет, сети не
// видно… Здесь решается, о чём и когда сказать человеку: одно событие — одно сообщение, а то, что так и
// не исправлено, напоминается (срочное — раз в час, остальное — дважды в сутки). Обрыв связи — не
// тревога, пока он короткий: иначе человек привыкнет закрывать сообщения сторожа не читая.
'use strict';
const T = require('./texts.js');

const URGENT_MS = 3600_000, AGAIN_MS = 12 * 3600_000, DOWN_MS = 30 * 60_000;
// Деньги под угрозой прямо сейчас, и без человека это может кончиться плохо.
const URGENT = new Set(['ALERT_TERMINAL', 'ALERT_RESERVE', 'ALERT_PUBLISH_FAILED', 'ALERT_BUMP_NO_COIN', 'ALERT_UNPROTECTED', 'reserve-auto']);
const BLIND = new Set(['ALERT_NODE_DOWN', 'ALERT_BAD_NODE_REPLY']);

const L3 = (ru, en, zh) => (lang) => ({ ru, en, zh }[T.langOf(lang)]);
const WHO = { cancel: L3('Отмена вывода', 'The cancellation', '取消交易'), reserve: L3('Аварийный вывод', 'The emergency withdrawal', '紧急提款'),
  start: L3('Начало вывода', 'The withdrawal start', '发起提款') };

// { title, body } события на языке lang. Правило одно для всех: что случилось, где деньги, один следующий шаг.
// Обрыв связи и сбой файлов — не взлом: так и говорим, иначе человек в испуге начнёт выводить деньги.
function wording(ev, lang) {
  const c = `${String(ev.netKey || '').startsWith('ltc') ? 'LTC' : 'BTC'}${ev.address ? ` …${String(ev.address).slice(-6)}` : ''}`;
  const say = (t, b) => ({ title: L3(...t)(lang), body: L3(...b)(lang) });
  const e = T.detail(ev.error, lang), why = e ? L3(` (${e})`, ` (${e})`, `（${e}）`)(lang) : '';
  const who = (WHO[ev.what] || WHO.cancel)(lang);
  switch (ev.kind) {
    case 'cancel-published': case 'cancel-already-published': return say(
      ['Чужой вывод отменён', "Someone else's withdrawal cancelled", '已取消他人提款'],
      [`Кто-то начал вывод из сейфа ${c}, сторож его отменил. Деньги возвращаются в сейф. Если вывод точно начинали не вы, откройте приложение и нажмите «Аварийный вывод».`,
        `Someone started a withdrawal from your ${c} vault and the watcher cancelled it. The money is returning to the vault. If it was definitely not you, open the app and press “Emergency withdrawal”.`,
        `有人从您的 ${c} 保险库发起提款，守护程序已将其取消。资金正在退回保险库。如果确定不是您发起的，请打开应用并点“紧急提款”。`]);
    case 'owner-unvault': return say(
      ['Начат вывод из сейфа', 'A vault withdrawal has started', '保险库提款已开始'],
      ev.last ? [`Идёт вывод из сейфа ${c}. Если это вы, ничего делать не нужно. Если не вы, деньги ещё можно спасти: откройте приложение и нажмите «Аварийный вывод».`,
        `A withdrawal from your ${c} vault is in progress. If it is you, there is nothing to do. If it is not, the money can still be saved: open the app and press “Emergency withdrawal”.`,
        `您的 ${c} 保险库正在提款。如果是您本人，无需任何操作。如果不是，资金仍可挽回：请打开应用并点“紧急提款”。`]
        : [`Идёт вывод из сейфа ${c}. Если это вы, ничего делать не нужно. Если не вы, деньги ещё на месте: откройте приложение и нажмите «Отменить вывод».`,
          `A withdrawal from your ${c} vault is in progress. If it is you, there is nothing to do. If it is not, the money is still in place: open the app and press “Cancel withdrawal”.`,
          `您的 ${c} 保险库正在提款。如果是您本人，无需任何操作。如果不是，资金仍在原处：请打开应用并点“取消提款”。`]);
    case 'cancel-bumped': case 'reserve-bumped': { const w = WHO[ev.kind === 'cancel-bumped' ? 'cancel' : 'reserve'](lang); return say(
      ['Доплачено за скорость', 'Paid extra for speed', '已加付加速费'],
      [`Сеть подорожала. ${w} (сейф ${c}): сторож доплатил ${ev.fee} из кошелька приложения. Делать ничего не нужно.`,
        `Network fees have risen. ${w} (${c} vault): the watcher added ${ev.fee} from the app wallet. There is nothing to do.`,
        `网络手续费上涨。${w}（${c} 保险库）：守护程序已从应用钱包加付 ${ev.fee}。无需任何操作。`]); }
    case 'reserve-auto': return say(
      ['Деньги отправлены на аварийный адрес', 'Money sent to the emergency address', '资金已发送到紧急地址'],
      [`Из сейфа ${c} шёл чужой вывод, отмены кончились, ответа от вас не было. Сторож отправил деньги на ваш аварийный адрес ${ev.to || ''}. Откройте тот кошелёк и убедитесь, что они пришли.`,
        `Someone else was withdrawing from your ${c} vault, the cancellations ran out and there was no answer from you. The watcher sent the money to your emergency address ${ev.to || ''}. Open that wallet and make sure it has arrived.`,
        `您的 ${c} 保险库有他人提款，取消次数已用尽，且未收到您的回应。守护程序已将资金发送到您的紧急地址 ${ev.to || ''}。请打开该钱包确认到账。`]);
    case 'ALERT_TERMINAL':
      if (ev.lone) return say(['Проверьте сейф', 'Check your vault', '请检查保险库'],
        [`Один обозреватель сети показывает чужой вывод из сейфа ${c}. Остальные его не видят: у них деньги на месте. Возможно, это ошибка обозревателя. Откройте приложение и проверьте.`,
          `One block explorer shows someone else's withdrawal from your ${c} vault. The others do not see it: there the money is in place. It may be an explorer error. Open the app and check.`,
          `有一个区块浏览器显示您的 ${c} 保险库存在他人提款。其他浏览器未看到：资金仍在原处。这可能是浏览器错误。请打开应用检查。`]);
      return say(['Из сейфа выводят деньги: нужен ваш ответ', 'Money is leaving your vault: your answer is needed', '保险库正在提款：需要您的回应'],
        [`Сейф ${c}: идёт вывод, отменить его уже нельзя, но деньги ещё не ушли. Начинали не вы — ${ev.noReserve ? 'верните их запасной фразой' : 'откройте приложение и нажмите «Аварийный вывод»'}. Начинали вы — нажмите «Это мой вывод».` +
            (ev.autoHours ? ` Без ответа сторож сам отправит деньги на аварийный адрес примерно через ${ev.autoHours} ч.` : ''),
        `Your ${c} vault: a withdrawal is in progress and can no longer be cancelled, but the money has not left yet. If it was not you, ${ev.noReserve ? 'recover the money with the backup phrase' : 'open the app and press “Emergency withdrawal”'}. If it was you, press “This is my withdrawal”.` +
            (ev.autoHours ? ` With no answer, the watcher will send the money to the emergency address in about ${ev.autoHours} h.` : ''),
        `您的 ${c} 保险库正在提款，已无法取消，但资金尚未转出。如果不是您发起的，${ev.noReserve ? '请用备用助记词取回资金' : '请打开应用并点“紧急提款”'}。如果是您发起的，请点“这是我的提款”。` +
            (ev.autoHours ? `若无回应，守护程序将在约 ${ev.autoHours} 小时后自动把资金发送到紧急地址。` : '')]);
    case 'ALERT_RESERVE': return say(
      ['Деньги ещё не ушли на аварийный адрес', 'The money has not reached the emergency address yet', '资金尚未发送到紧急地址'],
      [`Сторож отправляет деньги сейфа ${c} на ваш аварийный адрес, сеть пока не приняла${why}. Деньги ещё на месте, он повторяет сам. Чтобы не ждать, откройте приложение и нажмите «Аварийный вывод».`,
        `The watcher is sending the money of your ${c} vault to your emergency address, the network has not accepted it yet${why}. The money is still in place and the watcher keeps retrying. To avoid waiting, open the app and press “Emergency withdrawal”.`,
        `守护程序正在将您 ${c} 保险库的资金发送到紧急地址，网络尚未接受${why}。资金仍在原处，守护程序会继续重试。如不想等待，请打开应用并点“紧急提款”。`]);
    case 'ALERT_BUMP_NO_COIN': return say(
      ['Пополните кошелёк приложения', 'Top up the app wallet', '请为应用钱包充值'],
      [`Сеть подорожала, ${who.toLowerCase()} (сейф ${c}) ждёт блока. Деньги ещё на месте. Чтобы ускорить, положите в кошелёк приложения ${ev.need || ''} ${c.slice(0, 3)}.`,
        `Network fees have risen, ${who.replace(/^The/, 'the')} (${c} vault) is waiting for a block. The money is still in place. To speed it up, put ${ev.need || ''} ${c.slice(0, 3)} into the app wallet.`,
        `网络手续费上涨，${who}（${c} 保险库）正在等待打包。资金仍在原处。要加速，请向应用钱包存入 ${ev.need || ''} ${c.slice(0, 3)}。`]);
    case 'ALERT_BUMP': return say(
      ['Операция ждёт блока', 'The transaction is waiting for a block', '交易正在等待打包'],
      [`${who} (сейф ${c}) пока не в блоке${why}. Сторож повторит сам, делать ничего не нужно.`,
        `${who} (${c} vault) is not in a block yet${why}. The watcher will retry by itself, there is nothing to do.`,
        `${who}（${c} 保险库）尚未被打包${why}。守护程序会自动重试，无需任何操作。`]);
    case 'ALERT_UNPROTECTED': return say(
      ['Сторож сейчас не следит за сейфом', 'The watcher is not guarding the vault now', '守护程序目前未守护保险库'],
      ev.id === '*' ? [`Приложение не может прочитать данные сейфов${why}. Деньги этот сбой не трогает: они хранятся в сети, а не в приложении. Перезапустите приложение. Не поможет — восстановите сейфы из копии.`,
        `The app cannot read the vault data${why}. This failure does not touch the money: it is stored on the network, not in the app. Restart the app. If that does not help, restore the vaults from a backup.`,
        `应用无法读取保险库数据${why}。此故障不影响资金：资金保存在网络上，而不在应用中。请重新启动应用。如无效，请从备份恢复保险库。`]
        : [`Приложение не может проверить сейф ${c}${why}. Деньги этот сбой не трогает: они хранятся в сети, а не в приложении. Откройте приложение и посмотрите на сейф.`,
          `The app cannot check your ${c} vault${why}. This failure does not touch the money: it is stored on the network, not in the app. Open the app and look at the vault.`,
          `应用无法检查您的 ${c} 保险库${why}。此故障不影响资金：资金保存在网络上，而不在应用中。请打开应用查看该保险库。`]);
    case 'ALERT_FILES': return say(
      ['Файлы сейфа не читаются', 'The vault files cannot be read', '无法读取保险库文件'],
      [`Файлы сейфа ${c} повреждены. Деньги это не трогает, сторож охраняет сейф по копии в памяти. Не закрывайте приложение и восстановите сейф из копии.`,
        `The files of your ${c} vault are damaged. This does not touch the money, the watcher guards the vault from a copy in memory. Do not close the app and restore the vault from a backup.`,
        `您 ${c} 保险库的文件已损坏。这不影响资金，守护程序凭内存中的副本继续守护。请勿关闭应用，并从备份恢复保险库。`]);
    case 'reserve-elsewhere': return say(
      ['Сейф закрыт с другого устройства', 'Vault closed from the other device', '已从另一台设备关闭保险库'],
      [`Деньги сейфа ${c} ушли на ваш аварийный адрес. Если сейф закрывали вы, всё в порядке. Если не вы, проверьте второе устройство.`,
        `The money from your ${c} vault went to your emergency address. If it was you who closed it, all is well. If not, check the other device.`,
        `您的 ${c} 保险库资金已转到您的紧急地址。如果是您关闭的，一切正常。如果不是，请检查另一台设备。`]);
    case 'finished-elsewhere': return say(
      ['Вывод завершён', 'Withdrawal finished', '提款已完成'],
      ev.to ? [`Деньги сейфа ${c} ушли на адрес ${ev.to}. Адрес ваш — всё в порядке. Не ваш — на другом устройстве вирус: не вводите там пароли и фразы, остальные сейфы закройте с этого.`,
        `The money from your ${c} vault went to ${ev.to}. If the address is yours, all is well. If it is not, the other device has a virus: do not type passwords or phrases there, and close your other vaults from this one.`,
        `您的 ${c} 保险库资金已转到 ${ev.to}。如果是您的地址，一切正常。如果不是，说明另一台设备有病毒：请勿在那里输入密码或助记词，并用本设备关闭其他保险库。`]
      : [`Вывод из сейфа ${c}, который вы разрешили, завершён на другом устройстве.`,
        `The withdrawal you allowed from your ${c} vault was finished on the other device.`,
        `您批准的 ${c} 保险库提款已在另一台设备上完成。`]);
    case 'ALERT_LOCK_LOST': return say(
      ['Часть файлов сейфа пропала', 'Some of the vault files are missing', '保险库的部分文件已丢失'],
      [`У сейфа ${c} пропала с диска часть, закрытая паролем. Деньги на месте, сторож их охраняет. Чтобы снова выводить их, нажмите «Восстановить сейф»: нужны строка восстановления и основная фраза с бумаги. Проверьте компьютер на вирусы.`,
        `The password-locked part of your ${c} vault is missing from the disk. The money is in place and the watcher guards it. To withdraw it again, press “Restore a vault”: you need the recovery string and the main phrase from paper. Check the computer for viruses.`,
        `您 ${c} 保险库中用密码锁定的部分已从磁盘丢失。资金仍在原处，守护程序继续守护。要重新提款，请点“恢复保险库”：需要恢复字符串和纸上的主助记词。请检查电脑是否有病毒。`]);
    case 'ALERT_HEALED': return say(
      ['Файлы сейфа восстановлены', 'The vault files have been restored', '保险库文件已恢复'],
      ev.id === '*' ? ['Файл с ключами приложения кто-то стёр или испортил. Приложение восстановило его, сейфы охраняются. Проверьте компьютер на вирусы, а диск — на ошибки.',
        'The app key file was erased or damaged. The app restored it and the vaults are guarded. Check the computer for viruses and the disk for errors.',
        '应用的密钥文件被删除或损坏。应用已将其恢复，保险库仍受保护。请检查电脑是否有病毒、磁盘是否有错误。']
      : [`Файлы сейфа ${c} кто-то стёр или испортил. Приложение восстановило их, сейф охраняется. Проверьте компьютер на вирусы, а диск — на ошибки.`,
        `The files of your ${c} vault were erased or damaged. The app restored them and the vault is guarded. Check the computer for viruses and the disk for errors.`,
        `您 ${c} 保险库的文件被删除或损坏。应用已将其恢复，保险库仍受保护。请检查电脑是否有病毒、磁盘是否有错误。`]);
    case 'ALERT_NO_KEYS': return say(
      ['Сейф без ключей', 'A vault without keys', '保险库缺少密钥'],
      [`Файлы сейфа ${c} есть, а ключей к нему в приложении нет, поэтому сторож его не охраняет. Деньги это не трогает: они в сети. Нажмите «Восстановить сейф»: нужны строка восстановления и основная фраза с бумаги.`,
        `The files of a ${c} vault are here, but the app has no keys for it, so the watcher does not guard it. This does not touch the money: it is on the network. Press “Restore a vault”: you need the recovery string and the main phrase from paper.`,
        `应用中有 ${c} 保险库的文件，但没有对应的密钥，因此守护程序无法保护它。这不影响资金：资金在网络上。请点“恢复保险库”：需要恢复字符串和纸上的主助记词。`]);
    case 'ALERT_PUBLISH_FAILED': return say(
      ['Отмена пока не прошла', 'The cancellation has not gone through yet', '取消尚未成功'],
      [`Кто-то начал вывод из сейфа ${c}, сеть пока не приняла отмену${why}. Деньги ещё на месте, сторож повторяет сам. Откройте приложение: если отмена не пройдёт, нажмите «Аварийный вывод».`,
        `Someone started a withdrawal from your ${c} vault and the network has not accepted the cancellation yet${why}. The money is still in place and the watcher keeps retrying. Open the app: if the cancellation does not go through, press “Emergency withdrawal”.`,
        `有人从您的 ${c} 保险库发起提款，网络尚未接受取消交易${why}。资金仍在原处，守护程序会继续重试。请打开应用：如果取消仍不成功，请点“紧急提款”。`]);
    case 'ALERT_PUBLISH_UNCONFIRMED': return say(
      ['Отмена отправлена, ждём сеть', 'Cancellation sent, waiting for the network', '取消已发送，等待网络'],
      [`Отмена чужого вывода из сейфа ${c} отправлена, обозреватели её пока не показывают. Сторож проверяет дальше, делать ничего не нужно.`,
        `The cancellation of someone else's withdrawal from your ${c} vault was sent, the explorers do not show it yet. The watcher keeps checking, there is nothing to do.`,
        `您 ${c} 保险库的他人提款取消交易已发送，区块浏览器尚未显示。守护程序会继续检查，无需任何操作。`]);
    case 'ALERT_NODE_DOWN': case 'ALERT_BAD_NODE_REPLY': return say(
      ['Нет связи с сетью', 'No connection to the network', '无法连接网络'],
      ['Больше получаса не удаётся проверить сейфы. Это сбой связи: деньги хранятся в сети, выводить их не нужно. Проверьте интернет: пока связи нет, сторож не увидит чужой вывод.',
        "The vaults could not be checked for more than half an hour. This is a connection failure: the money is stored on the network, there is no need to withdraw it. Check the internet: without a connection the watcher cannot see someone else's withdrawal.",
        '已超过半小时无法检查保险库。这是连接故障：资金保存在网络上，无需提取。请检查网络：没有连接，守护程序无法发现他人提款。']);
    case 'ALERT_NO_EVIDENCE': return say(
      ['Обозреватели не показывают сейф', 'The explorers do not show the vault', '区块浏览器未显示保险库'],
      [`Обозреватели сети не показывают денег сейфа ${c}. Так бывает, если сейф уже закрыт с другого устройства или обозреватели отстали. Ничего не отправляйте: откройте приложение и проверьте сейф.`,
        `The block explorers do not show the money of your ${c} vault. This happens when the vault was already closed from another device or the explorers lag behind. Do not send anything: open the app and check the vault.`,
        `区块浏览器未显示您 ${c} 保险库的资金。如果保险库已在另一台设备上关闭，或浏览器数据滞后，就会出现这种情况。请勿发送任何资金：打开应用检查保险库。`]);
    default: return say(['Сейф: нужна проверка', 'Vault: please check', '保险库：请检查'],
      [`Приложение просит проверить сейф ${c}: ${ev.kind}${why}. Откройте приложение.`, `The app asks you to check your ${c} vault: ${ev.kind}${why}. Open the app.`, `应用请您检查 ${c} 保险库：${ev.kind}${why}。请打开应用。`]);
  }
}

// События одного обхода → то, что сказать сейчас: [{ urgent, first, money, title(lang), body(lang) }].
// first — впервые (повтор можно показать тише); money — деньги сдвинулись, список сейфов устарел.
function createTeller({ now = Date.now } = {}) {
  const told = new Map();                            // событие → когда сказали
  const blind = new Map();                           // сейф → с какого времени не видно сети
  return function tell(events) {
    const out = [], at = now(), seen = new Set(), dark = [];
    for (const ev of events || []) {
      if (!ev || typeof ev.kind !== 'string' || ev.kind === 'would-cancel' || ev.kind === 'none') continue;
      if (BLIND.has(ev.kind)) { seen.add(ev.id); if (!blind.has(ev.id) || blind.get(ev.id) > at) blind.set(ev.id, at); if (at - blind.get(ev.id) >= DOWN_MS) dark.push(ev); continue; }
      push(ev, `${ev.id}|${ev.kind}|${ev.level}|${ev.cancelTxid || ''}|${ev.lone ? 1 : 0}`);
    }
    // О сети — одно сообщение на все сейфы, а не по одному на каждый.
    for (const id of [...blind.keys()]) if (!seen.has(id)) blind.delete(id);
    if (dark.length) push(dark[0], 'blind'); else if (!blind.size) told.delete('blind');
    return out;

    function push(ev, key) {
      const last = told.get(key), alert = /^ALERT/.test(ev.kind);
      // Денег не видно — один раз за запуск: сейф могли закрыть с другого устройства.
      const again = !alert || ev.kind === 'ALERT_NO_EVIDENCE' || ev.kind === 'ALERT_NO_KEYS' ? Infinity : URGENT.has(ev.kind) && !ev.lone ? URGENT_MS : AGAIN_MS;
      if (last !== undefined && last <= at && at - last < again) return;
      told.set(key, at);
      out.push({ kind: ev.kind, id: ev.id, first: last === undefined, urgent: URGENT.has(ev.kind) && !ev.lone,
        money: /^(cancel|reserve|owner)/.test(ev.kind) || ev.kind === 'ALERT_TERMINAL',
        title: (lang) => wording(ev, lang).title, body: (lang) => wording(ev, lang).body });
    }
  };
}

module.exports = { createTeller, wording };
