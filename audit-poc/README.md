# PoC независимого аудита (REPORT_15) и исследований N-01 / П1 / CPFP / ПУЛЬТ

> **После исправлений от 01.09.2026 (REPORT_20)** часть PoC демонстрирует уже ЗАКРЫТЫЕ
> дефекты и потому ведёт себя иначе:
>
> | PoC | было | стало |
> |---|---|---|
> | `poc1_hard_bounds.js` | эксплойт проходил | бросает `FEE_TOO_HIGH` — заменён на `poc1b_frozen.js` |
> | `poc4_deposit.js` | `Invalid Schnorr signature` | `ПРИНЯТА` |
> | `poc5_bundle.js` | bundle с битой отменой ПРИНЯТ | `CANCEL_BAD_SIGNATURE` |
> | `poc6_policy.js` | force удалял bundle | bundle выживает — см. `poc6b_force.js` |
> | `poc2_revault_domain.js` | обход | обход остаётся: B-3 закрыт частично |
> | `poc11_change.js` | сдача без отмены | остаётся открытым (B-12) |
>
> Новые регрессии: `poc1b_frozen.js` (7/7), `poc6b_force.js` (8/8).
> Оригиналы файлов до правок — в истории изменений.


Скрипты самостоятельные: код проекта они не меняют, только используют его модули.
Корень репозитория передаётся через `AV_ROOT`.

## Запуск

```bash
export AV_ROOT="$PWD"

# без узла
node audit-poc/poc1_hard_bounds.js      # утв. 4 и 5: изменяемые HARD и LEVEL_DAYS
node audit-poc/poc2_revault_domain.js   # утв. 9: обход изоляции домена revault
node audit-poc/poc6_policy.js           # утв. 3, метаданные якоря, обрыв пересоздания
node audit-poc/poc8_bip352.js           # утв. 12: официальные векторы BIP-352
                                        #   нужен /tmp/av/official_vectors.json:
                                        #   curl -sSfL -o /tmp/av/official_vectors.json \
                                        #   https://raw.githubusercontent.com/bitcoin/bips/master/bip-0352/send_and_receive_test_vectors.json

# на узле Bitcoin regtest
./scripts/with_regtest.sh audit-poc/poc3_live.js        # утв. 1, 2, 6
./scripts/with_regtest.sh audit-poc/poc4_deposit.js     # B-1: слой депозита без тапвика
./scripts/with_regtest.sh audit-poc/poc5_bundle.js      # утв. 7 и B-4
./scripts/with_regtest.sh audit-poc/poc7_restore.js     # утв. 8, 11 и зрелый вывод
./scripts/with_regtest.sh audit-poc/poc10_keys_bundle.js # утв. 9 и 10
./scripts/with_regtest.sh audit-poc/poc11_change.js     # B-12: сдача без отмены
./scripts/with_regtest.sh audit-poc/n01_proto.js        # N-01: матрица полномочий

# на узле Litecoin regtest (сначала ./scripts/fetch_litecoin.sh)
./scripts/with_litecoin.sh audit-poc/poc9_ltc.js        # утв. 13 и B-6
./scripts/with_litecoin.sh audit-poc/n01_proto.js       # N-01 на LTC
./scripts/with_litecoin.sh audit-poc/n01_compare.js     # B-8 и размеры трат
```

Ключи во всех скриптах одноразовые, сети только regtest.

## Прототип «чистого предподписа» (REPORT_17)

```bash
export AV_ROOT="$PWD"
./scripts/with_regtest.sh  audit-poc/p0_seq_in_sig.js   # задержка живёт в подписи, а не в скрипте
./scripts/with_regtest.sh  audit-poc/p1_proto.js        # все 10 требований, 20 проверок
./scripts/with_regtest.sh  audit-poc/p2_finite.js       # почему предподписанная защита конечна
./scripts/with_litecoin.sh audit-poc/p1_proto.js        # то же на Litecoin (19/20: дескриптор)
```

## CPFP предподписанной цепочки (REPORT_18)

```bash
export AV_ROOT="$PWD"
./scripts/with_regtest.sh   audit-poc/c0_policy.js   # пороги и возможности узла
./scripts/with_regtest.sh   audit-poc/c1_cpfp.js     # якорь + разгон по всем уровням (16/16)
./scripts/with_litecoin.sh  audit-poc/c1_cpfp.js     # то же на Litecoin (16/16)
./scripts/with_litecoin.sh  audit-poc/c2_floor.js    # минимум якоря, пиннинг, порог ретрансляции
./scripts/with_litecoin.sh  audit-poc/c3_pin.js      # правило «ребёнок вместе с родителем»

# сценарий «родитель ниже порога» на Bitcoin требует узла с реалистичным порогом:
audit-poc/with_btc_floor.sh audit-poc/c2_floor.js    # свой узел, minrelaytxfee=5 сат/вБ
audit-poc/with_btc_floor.sh audit-poc/c3_pin.js
```

`with_btc_floor.sh` поднимает отдельный узел в `~/.av-regtest-floor` и репозиторий не трогает.

## Встраивание в ПУЛЬТ: механизм предподписи под предсказанный outpoint (REPORT_19)

```bash
export AV_ROOT="$PWD"
./scripts/with_regtest.sh  audit-poc/d1_change_vault.js   # сдача -> новый холодный сейф (8/8)
./scripts/with_regtest.sh  audit-poc/d2_rotate_set.js     # набор экземпляров + ротация ключей (7/7)
./scripts/with_litecoin.sh audit-poc/d1_change_vault.js audit-poc/d2_rotate_set.js   # то же на LTC
```

./scripts/with_regtest.sh  audit-poc/d3_watcher.js        # сторож без ключей + протокол разрешений (5/5)
```

Механизм: txid segwit-транзакции не зависит от свидетеля, поэтому outpoint будущего выхода
известен до подписания и под него можно предподписать цепочку нового сейфа.

Сторож приватных ключей не держит: владелец подписывает ключом main разрешение на анвол
конкретного outpoint, сторож только проверяет подпись. Нет разрешения — публикует отмену
вместе с разгоняющим ребёнком.

```

## Ночь 1–2 сентября 2026 (отчёт 21)

| файл | что делает | как запустить |
|---|---|---|
| `e1_anchor_margin.js` | измеряет бисекцией порог принятия якоря и запас над ним; проверяет, что разгон CPFP работает при разных номиналах | `./scripts/with_regtest.sh audit-poc/e1_anchor_margin.js` |
| `e2_bundle_size.js` | размер `bundle.json` при глубине цепочки 1/3/5/10 | `./scripts/with_regtest.sh audit-poc/e2_bundle_size.js` |
| `e3_bundle_core.js` | сколько данных в bundle действительно несводимо; сколько это в gzip и в QR-кодах | `./scripts/with_regtest.sh audit-poc/e3_bundle_core.js` |
| `e4_bundle_restore.js` | восстановление цепочки из ядра резерва: полный вариант без единого приватного ключа и минимальный с ключом revault | `./scripts/with_regtest.sh audit-poc/e4_bundle_restore.js` |

У всех четырёх есть вариант с `./scripts/with_litecoin.sh` — проверены на обеих сетях.

Новые тесты, вошедшие в штатный набор (не PoC, а `npm`-скрипты):

```
npm run test:property        # метаморфные свойства + инвариант привязки к outpoint
npm run test:timelocks       # боевые значения таймлоков на живом узле
npm run test:attacker        # матрица атакующего
npm run test:mainnet-params  # боевые параметры сетей, узел не нужен
npm run test:mutation        # мутационное тестирование, ~25 минут
npm run test:gate            # быстрые широкие ворота (263 проверки)
npm run preflight            # всё вместе, включая LTC и мутации
```
