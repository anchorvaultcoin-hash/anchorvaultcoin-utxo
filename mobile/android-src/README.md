# Нативный код приложения Android (BTC/LTC)

Здесь лежит нативная часть приложения AnchorVaultCoin для Android, которую трогает модуль
сейфов BTC/LTC: сторож в фоне, хранилище сейфов, копия сейфов, защита от вылетов,
обновления. Пути повторяют проект Capacitor (`android/…`).

Исходный проект — `anchorvault-mobile`, ветка `android-watch-1.2.0`, база `0e53025`.
`mobile/build_apk.sh` перед каждой сборкой кладёт эти файлы в рабочую копию проекта
(`.android-work/mob/android`), поэтому правки делаются **здесь**.

Что где:
- `watch/WatchtowerPlugin.java`, `WatchRunner.java`, `WatchEngine.java`, `WatchPlan.java`,
  `Esplora.java`, `WatchStore.java`, `WatchNotifier.java`, `WatchJobService.java` — фоновый
  сторож: план каждого сейфа, «Это вы?», отмена сам через половину ожидания;
- `watch/VaultBoxPlugin.java` — хранилище сейфов и кошелька (AES-256-GCM, ключ в Android Keystore);
- `watch/BackupPlugin.java` — копия сейфов: «Загрузки/AnchorVaultCoin», «Поделиться», выбор файла
  (шифрует страница ключом из фразы кошелька, здесь файл не читается);
- `MainActivity.java` — запись причины сбоя; потоки `av-*` не закрывают приложение;
- `update/` — обновление приложения по подписанному списку выпусков.

Сборка: `mobile/build_apk.sh main|test <имя файла.apk>`.
