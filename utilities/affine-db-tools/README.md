# AFFiNE database utilities

Утилиты для проверки, резервного копирования, восстановления и пересборки баз данных AFFiNE через прямой HTTP/GraphQL/WebSocket/Yjs (без MCP). Проверены на self-hosted AFFiNE 0.27.4.

## Состав

| Файл | Назначение |
|---|---|
| `affine-db-guard.mjs` | Универсальная защита баз: `backup`, `verify`, `repair`. Не привязан к конкретному воркспейсу: workspace и доступы передаются параметрами или env. |
| `rebuild.mjs` | Идемпотентная пересборка схемы/вьюх/строк/связей по `manifest.json` с бэкапами перед записью. |
| `lib.mjs` | Общий клиент AFFiNE (логин, GraphQL, WebSocket, Yjs). Секреты читаются только из env. |
| `gen_manifest.py` | Построение `manifest.json` из подготовленных данных экспорта Notion (HTML/CSV/схема вьюх). |
| `restore_cells.mjs` | Восстановление потерянных ячеек из pre-rebuild Yjs-бэкапов (40 баз) и манифеста (отдельная база). |
| `final_audit.mjs` | Финальная сверка всех баз/вьюх/связей/ячеек с манифестом. |

## Переменные окружения

Секреты в репозитории не хранятся. Перед запуском:

```bash
export AFFINE_BASE="http://172.17.0.1:3010"
export AFFINE_WS="ws://172.17.0.1:3010"
export AFFINE_WORKSPACE="<workspace-uuid>"
export AFFINE_EMAIL="<email>"
export AFFINE_PASSWORD="<password>"
export AFFINE_USER_ID="<user-uuid>"   # для rebuild.mjs
```

Либо для `affine-db-guard.mjs` можно передать `--creds /path/creds.json` (ключи `email`, `password`).

## 1. affine-db-guard.mjs (рекомендуемый, универсальный)

Всегда сначала бэкап и dry-run, только потом запись.

```bash
# Бэкап документов и baseline непустых ячеек
node affine-db-guard.mjs backup --workspace "$AFFINE_WORKSPACE" --creds ./creds.json \
  --doc <docId> --doc <docId> --out ./affine-backup

# Проверка структуры и потерь ячеек относительно baseline (read-only)
node affine-db-guard.mjs verify --workspace "$AFFINE_WORKSPACE" --creds ./creds.json \
  --baseline ./affine-backup/baseline.json --doc <docId>

# Показать расхождения со старым бэкапом (ничего не пишет)
node affine-db-guard.mjs repair --backup ./affine-backup --workspace "$AFFINE_WORKSPACE" \
  --creds ./creds.json --doc <docId>

# Восстановить ячейки и сразу проверить после записи
node affine-db-guard.mjs repair --apply --backup ./affine-backup --workspace "$AFFINE_WORKSPACE" \
  --creds ./creds.json --doc <docId>
```

`verify` проверяет: `sys:version == 3`, корректность схемы `sort` у вьюх, уникальность колонок, дубли/количество связей строк, потерю непустых значений относительно baseline. `repair` сопоставляет старые и новые колонки по имени и набору опций, строки — по rowId или LinkedPage, конвертирует select/multi-select/date/number/rich-text, не затирает существующее непустое значение пустым и делает readback-проверку после push.

## 2. rebuild.mjs + lib.mjs

Нужны `manifest.json` и заполненные env-переменные выше.

```bash
# Предпросмотр без записи
node rebuild.mjs --dry-run --manifest /path/manifest.json --backup-dir ./backups/dryrun --report ./dryrun_report.json

# Применение с бэкапом и отчётом
node rebuild.mjs --manifest /path/manifest.json --backup-dir ./backups/apply --report ./apply_report.json
```

Перед записью сохраняет Yjs-снимки документов в `--backup-dir`, после — отчёт со статусами. Повторный запуск идемпотентен по схеме/вьюхам/связям. Для колонок, переименованных или сменивших тип при переносе из Notion, используется сопоставление по имени и опциям; пустое вычисленное значение не затирает существующее непустое.

## 3. gen_manifest.py

Строит `manifest.json` из подготовленных файлов экспорта Notion. В текущем виде ожидает каталог `/tmp/sasha_phase2_prep` с промежуточными JSON экспорта и сохраняет результат в `OUT`. Для нового экспорта пути/входные файлы нужно адаптировать; это не полностью автономный парсер произвольного ZIP Notion.

## 4. restore_cells.mjs и final_audit.mjs

Проектные скрипты конкретного импорта (пути к `manifest.json`, `backups/`, `sasha_fallback_view_pages.json` и ID хостов заданы внутри). Запускать из каталога с `manifest.json`:

```bash
node restore_cells.mjs          # dry-run, показывает diff по колонкам
node restore_cells.mjs --apply  # восстановление + readback
node final_audit.mjs            # полная сверка, пишет final_audit.json
```

## Важно

- `backup`/`repair` понимают оба формата Yjs-бэкапов: бинарный `.yjs` и legacy `.yjs.b64` (base64 или список байтов через запятую).
- Никаких паролей, токенов и персональных данных в репозитории нет.
- Полного «одна кнопка: любой экспорт Notion → AFFiNE без ошибок» пока нет: `rebuild.mjs` работает по готовому `manifest.json`, а `gen_manifest.py` требует адаптации под конкретный экспорт. Перед применением к новому воркспейсу обязательны тестовый dry-run и проверка `affine-db-guard.mjs verify`.
