package com.anchorvaultcoin.securewallet;
import java.util.ArrayList;
import java.util.List;
/** Слова окна для сверки со страницей (SignWords виден только внутри своего пакета). */
public final class IdentityProbe {
    public static List<String> words() {
        List<String> out = new ArrayList<>();
        for (String l : new String[] { "ru", "en", "zh" }) {
            for (String t : new String[] { "Withdraw", "EmergencyWithdraw", "RecoverToSafe", "EarlyClose", "TransferVault", "InitSecureTransfer", "AcceptVaultTransfer", "SetTimelock", "SetVoluntaryLock", "RotateAuthKeys", "Unknown" })
                out.add(l + "|" + t + "|" + SignWords.op(l, t));
            out.add(l + "|title|" + SignWords.title(l)); out.add(l + "|tx|" + SignWords.tx(l));
            out.add(l + "|to|" + SignWords.to(l, "0xAb", "1500000000000000000").replace("\n", "⏎")); out.add(l + "|zero|" + SignWords.to(l, "0xAb", "0")); out.add(l + "|none|" + SignWords.to(l, "", null)); out.add(l + "|odd|" + SignWords.to(l, null, "мусор"));
        }
        return out;
    }
}
