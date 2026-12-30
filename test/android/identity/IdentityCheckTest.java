import android.app.KeyguardManager;
import android.os.Build;
import android.os.Looper;
import android.view.View;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricManager.Authenticators;
import androidx.biometric.BiometricPrompt;
import androidx.fragment.app.FragmentActivity;
import com.anchorvaultcoin.securewallet.IdentityCheck;
import com.anchorvaultcoin.securewallet.IdentityProbe;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** «Это вы?» (IdentityCheck) на подделках Android: нет «да» — нет подписи, ответ один, чужому запросу он не достаётся. */
public class IdentityCheckTest {
    static int ok, fail;
    static void say(boolean g, String l) { if (g) ok++; else fail++; System.out.println((g ? "OK  " : "FAIL") + " " + l); }
    static final int CODE = Authenticators.DEVICE_CREDENTIAL, STRONG = Authenticators.BIOMETRIC_STRONG | CODE, WEAK = Authenticators.BIOMETRIC_WEAK | CODE;
    static class Ans implements IdentityCheck.Done {
        final List<String> got = new ArrayList<>();
        @Override public void yes(boolean asked) { got.add("да " + asked); }
        @Override public void no(boolean byPerson, String why) { got.add("нет " + byPerson + " " + why); }
        boolean is(String... s) { return got.equals(Arrays.asList(s)); }
    }
    static FragmentActivity a;
    static void phone(boolean secure, int... ways) {
        if (IdentityCheck.open()) { BiometricPrompt.fail(BiometricPrompt.ERROR_CANCELED); }
        View.pass(60000); a = new FragmentActivity(); BiometricManager.able.clear(); for (int w : ways) BiometricManager.able.add(w);
        KeyguardManager.secure = secure; BiometricManager.throwing = false; BiometricPrompt.breaks = false; Build.VERSION.SDK_INT = 34; BiometricPrompt.opened = 0; BiometricPrompt.cancelled = 0;
    }
    static Ans ask(FragmentActivity on, String what) { Ans r = new Ans(); IdentityCheck.ask(on, "Подтвердите, что это вы", what, "Куда: 0x1", r); return r; }

    public static void main(String[] args) {
        phone(true, STRONG, WEAK, CODE);
        Ans r = ask(a, "Вывод");
        say(r.got.isEmpty() && IdentityCheck.open() && BiometricPrompt.opened == 1 && BiometricPrompt.last.way == STRONG && "Вывод".equals(BiometricPrompt.last.sub) && "Куда: 0x1".equals(BiometricPrompt.last.text), "окно открыто, называет операцию и адрес; до ответа подписи нет");
        a.client.onAuthenticationFailed();
        say(r.got.isEmpty(), "не тот палец — ещё не ответ: окно ждёт дальше");
        BiometricPrompt.yes(); BiometricPrompt.yes(); BiometricPrompt.fail(BiometricPrompt.ERROR_CANCELED);
        say(r.is("да true") && !IdentityCheck.open(), "палец подошёл — одно «да», повторы ничего не меняют");

        int[] all = { 1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 99 }; StringBuilder bad = new StringBuilder();
        for (int code : all) { phone(true, WEAK); r = ask(a, "Вывод"); BiometricPrompt.fail(code); BiometricPrompt.yes(); View.pass(5000);
            boolean person = code == 10 || code == 13; if (r.got.size() != 1 || !r.got.get(0).startsWith("нет " + person) || IdentityCheck.open()) bad.append(' ').append(code).append(r.got); }
        say(bad.length() == 0, "любая ошибка — «нет», и следующий запрос не заперт; сам закрыл окно только человек" + bad);
        String[] why = new String[4]; int[] codes = { BiometricPrompt.ERROR_TIMEOUT, BiometricPrompt.ERROR_LOCKOUT, BiometricPrompt.ERROR_CANCELED, BiometricPrompt.ERROR_VENDOR };
        for (int i = 0; i < 4; i++) { phone(true, WEAK); r = ask(a, "Вывод"); BiometricPrompt.fail(codes[i]); why[i] = r.got.get(0); }
        say(Arrays.equals(why, new String[] { "нет false timeout", "нет false lockout", "нет false away", "нет false error" }), "причина названа: время вышло, датчик заперт, экран ушёл, сбой");

        phone(false); r = ask(a, "Вывод");
        say(r.is("да false") && BiometricPrompt.opened == 0, "на телефоне нет ни отпечатка, ни кода — пускаем и говорим, что не спросили");
        phone(true); r = ask(a, "Вывод");
        say(BiometricPrompt.opened == 1 && BiometricPrompt.last.way == WEAK && r.got.isEmpty(), "старый Android про код не отвечает, но экран блокировки есть — спрашиваем");
        phone(true, WEAK, CODE); ask(a, "x"); int w1 = BiometricPrompt.last.way; phone(true, CODE); ask(a, "x"); int w2 = BiometricPrompt.last.way;
        say(w1 == WEAK && w2 == CODE, "нет надёжного датчика — обычный, нет никакого — код");
        phone(true); Build.VERSION.SDK_INT = 22; KeyguardManager.oldAsk = KeyguardManager.newAsk = 0; int w3 = IdentityCheck.way(a);
        say(w3 == WEAK && KeyguardManager.newAsk == 0 && KeyguardManager.oldAsk == 1, "до Android 6 не зовём того, чего там нет");
        phone(true); BiometricManager.throwing = true; r = ask(a, "x");
        say(BiometricPrompt.opened == 1 && r.got.isEmpty(), "проверка датчиков сломана — спрашиваем кодом, а не пускаем");

        phone(true, STRONG); Ans one = ask(a, "Аварийный адрес"), two = ask(a, "Вывод");
        say(two.is("нет false busy") && BiometricPrompt.opened == 1 && one.got.isEmpty(), "окно уже открыто — второй запрос получает отказ, а не чужое «да»");
        View.pass(60000); two = ask(a, "Вывод"); BiometricPrompt.yes();
        say(two.is("нет false busy") && one.is("да true"), "человек думает долго — окно всё ещё его, ответ достаётся первому запросу");

        phone(true, STRONG); one = ask(a, "Первая"); a.focus = true; two = ask(a, "Вторая");
        say(two.is("нет false busy"), "окно ещё выходит на экран — рано считать его пропавшим");
        View.pass(3001); Ans three = ask(a, "Третья");
        say(one.is("нет false lost") && three.got.isEmpty() && BiometricPrompt.cancelled == 1 && BiometricPrompt.opened == 1, "окно пропало — прежний запрос закрыт отказом, новый ждёт паузу");
        BiometricPrompt.yes(); Ans four = ask(a, "Четвёртая");
        say(one.is("нет false lost") && three.got.isEmpty() && four.is("нет false busy"), "поздний ответ пропавшего окна никому не засчитан, место занято ждущим");
        View.pass(700);
        say(BiometricPrompt.opened == 2 && "Третья".equals(BiometricPrompt.last.sub), "после паузы новое окно открылось само"); BiometricPrompt.yes();
        say(three.is("да true"), "и спросило именно о своей операции");

        phone(true, STRONG); one = ask(a, "Первая"); View.pass(9000); IdentityCheck.sweep(); boolean kept = one.got.isEmpty(); a.focus = true; IdentityCheck.sweep(); IdentityCheck.sweep();
        say(kept && one.is("нет false lost") && !IdentityCheck.open(), "нажатие на экране закрывает только пропавшее окно, открытое — нет");
        phone(true, STRONG); one = ask(a, "Первая"); a.focus = true; IdentityCheck.sweep(); say(one.got.isEmpty(), "окно ещё выходит на экран — нажатие его не трогает");
        phone(true, STRONG); one = ask(a, "Первая"); a.destroyed = true; FragmentActivity b = new FragmentActivity(); two = ask(b, "Вторая"); View.pass(700);
        say(one.is("нет false lost") && BiometricPrompt.on == b && two.got.isEmpty(), "экран пересоздан — окно открывается на новом"); BiometricPrompt.yes();
        say(two.is("да true"), "и отвечает новому запросу");

        for (int i = 0; i < 3; i++) { phone(true, STRONG); if (i == 0) a.finishing = true; else if (i == 1) a.destroyed = true; else a.fm.saved = true; r = ask(a, "Вывод");
            say(r.is("нет false away") && BiometricPrompt.opened == 0 && !IdentityCheck.open(), "экран " + new String[] { "закрывается", "уничтожен", "ушёл в фон" }[i] + " — сразу отказ, а не вечное ожидание"); }
        r = new Ans(); IdentityCheck.ask(null, "t", "x", "", r); say(r.is("нет false away"), "экрана нет — отказ");
        r = new Ans(); phone(true, STRONG); IdentityCheck.ask(new android.app.Activity(), "t", "x", "", r); say(r.is("нет false error"), "экран не того вида — отказ, а не «да»");

        phone(true, STRONG); BiometricPrompt.breaks = true; r = ask(a, "Вывод"); BiometricPrompt.breaks = false; two = ask(a, "Вывод"); BiometricPrompt.yes();
        say(r.is("нет false error") && two.is("да true"), "окно не открылось — отказ, следующий запрос работает");
        r = new Ans(); phone(true, STRONG); IdentityCheck.ask(a, "", "x", null, r); say(r.is("нет false error") && !IdentityCheck.open(), "пустой заголовок — отказ, а не падение");

        StringBuilder none = new StringBuilder();
        for (int code : new int[] { 1, 2, 4, 7, 8, 9, 11, 12, 15 }) { phone(true, STRONG, WEAK, CODE); r = ask(a, "Вывод"); BiometricPrompt.fail(code); boolean quiet = r.got.isEmpty() && BiometricPrompt.opened == 1; two = ask(a, "Другая"); View.pass(700);
            boolean again = BiometricPrompt.opened == 2 && BiometricPrompt.last.way == CODE && "Вывод".equals(BiometricPrompt.last.sub); BiometricPrompt.yes(); if (!quiet || !again || !r.is("да true") || !two.is("нет false busy")) none.append(' ').append(code); }
        say(none.length() == 0, "датчик не работает — то же самое спрашивает код телефона, человек не заперт" + none);
        phone(true, STRONG, CODE); r = ask(a, "Вывод"); BiometricPrompt.fail(BiometricPrompt.ERROR_LOCKOUT); View.pass(700); BiometricPrompt.fail(BiometricPrompt.ERROR_LOCKOUT); View.pass(5000);
        say(r.is("нет false lockout") && BiometricPrompt.opened == 2, "и код не подошёл — отказ, без бесконечных окон");
        phone(true, STRONG, CODE); r = ask(a, "Вывод"); BiometricPrompt.fail(BiometricPrompt.ERROR_VENDOR); a.fm.saved = true; View.pass(700);
        say(r.is("нет false away") && !IdentityCheck.open(), "пока ждали второе окно, приложение свернули — отказ");

        phone(true, STRONG); Looper.onMain = false; Looper.moved = 0; r = ask(a, "Вывод"); Looper.onMain = true;
        say(Looper.moved == 1 && BiometricPrompt.opened == 1, "запрос из другого потока переходит в главный"); BiometricPrompt.yes(); say(r.is("да true"), "и отвечает так же");
        for (String s : IdentityProbe.words()) System.out.println("WORD " + s);
        System.out.println("ИТОГ: " + ok + " пройдено, " + fail + " провалено.");
        System.exit(fail == 0 ? 0 : 1);
    }
}
