package com.anchorvaultcoin.securewallet;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.Locale;

/** Слова окна «это вы?»: их дают сами подписываемые данные, а не страница. Названия — те же, что в пульте (OPN). */
public final class SignWords {
    private SignWords() { }

    static String pick(String lang, String ru, String en, String zh) {
        String l = lang == null || !lang.matches("ru|en|zh") ? Locale.getDefault().getLanguage() : lang;
        return "ru".equals(l) ? ru : "zh".equals(l) ? zh : en;
    }

    public static String title(String lang) { return pick(lang, "Подтвердите, что это вы", "Confirm it is you", "请确认是您本人"); }

    /** Подпись ключом сейфа (EIP-712). Незнакомый вид подписи показывается как есть. */
    static String op(String lang, String type) {
        switch (type) {
            case "Withdraw": return pick(lang, "Вывод из сейфа", "Withdrawal from the vault", "从保险库提取");
            case "EmergencyWithdraw": return pick(lang, "Вывод на любой адрес", "Withdrawal to any address", "提取至任意地址");
            case "RecoverToSafe": return pick(lang, "Вывод на аварийный адрес", "Withdrawal to the emergency address", "提取至紧急地址");
            case "EarlyClose": return pick(lang, "Досрочное закрытие сейфа", "Early closing of the vault", "提前关闭保险库");
            case "TransferVault": case "InitSecureTransfer": return pick(lang, "Передача сейфа другому кошельку", "Handing the vault over to another wallet", "将保险库转移给另一个钱包");
            case "AcceptVaultTransfer": return pick(lang, "Согласие принять сейф", "Consent to receive a vault", "同意接收保险库");
            case "SetTimelock": return pick(lang, "Срок ожидания сейфа", "Waiting time of the vault", "保险库等待时间");
            case "SetVoluntaryLock": return pick(lang, "Заморозка сейфа", "Freezing the vault", "冻结保险库");
            case "RotateAuthKeys": return pick(lang, "Смена ключей сейфа", "Changing the vault keys", "更换保险库密钥");
            default: return type;
        }
    }

    static String tx(String lang) { return pick(lang, "Операция в сети Ethereum", "Ethereum network operation", "以太坊网络操作"); }

    /** Куда и сколько ETH — из подписываемых полей; чего в них нет, о том и не пишем. */
    static String to(String lang, String to, String wei) {
        String s = to == null || to.isEmpty() ? "" : pick(lang, "Куда: ", "To: ", "收款地址：") + to;
        BigInteger v; try { v = new BigInteger(wei == null || wei.isEmpty() ? "0" : wei); } catch (NumberFormatException e) { v = BigInteger.ZERO; }
        if (v.signum() <= 0) return s;
        String sum = new BigDecimal(v).movePointLeft(18).stripTrailingZeros().toPlainString() + " ETH";
        return s + (s.isEmpty() ? "" : "\n") + pick(lang, "Сумма: ", "Amount: ", "金额：") + sum;
    }
}
