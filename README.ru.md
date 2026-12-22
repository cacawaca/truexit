# truexit

![truexit: не даёт упавшим тестам спрятаться за | tail](docs/cover.svg)

**ИИ-агент говорит, что тесты прошли. Но код возврата он увидел от `tail`.**

[English version](README.md)

Агенты укорачивают длинный вывод, чтобы сэкономить контекст:

```console
$ npm test 2>&1 | tail -20
$ echo $?
0          # npm test упал. Этот 0 вернул tail.
```

Shell сообщает код *последней* команды в конвейере, поэтому упавшие тесты выглядят успешными. Хуже того, `npm test | tail && git commit` закоммитит сломанный код. По [замеру одной команды на 150 сессиях Claude Code](https://github.com/anthropics/claude-code/issues/104504), 1514 из 2084 запусков тестов (73%) шли через `tail` или `head`.

truexit ловит такие команды до запуска и даёт агенту исправленный вариант. Без зависимостей, без сети и без обращений к модели.

## Проверьте, как часто это бывает у вас

```bash
npx github:cacawaca/truexit scan
```

Команда локально читает историю Claude Code и показывает, у скольких тестов, сборок и линтеров код возврата мог соврать и сколько из них на самом деле упали, вернув 0. Данные не покидают компьютер.

## Установка в Claude Code

```
/plugin marketplace add cacawaca/truexit
/plugin install truexit@truexit
```

Нужен Node.js 20 или новее. После установки команда, которая скрыла бы ошибку, не запускается, а Claude получает объяснение и готовую замену:

```
set -o pipefail; npm test 2>&1 | tail -20
```

Хук никогда не одобряет команды сам, поэтому ваши правила разрешений работают как раньше. Если сломается сам truexit, он промолчит, и команда выполнится как обычно.

## Что он находит

| Команда | Проблема | По умолчанию |
| :- | :- | :- |
| `npm test \| tail` | код возврата от `tail` | блокирует |
| `pytest \|\| true` | ошибка превращена в 0 | блокирует |
| `make > log 2>&1; tail log` | вывод спрятан, код заменён | блокирует |
| `npm run lint; npm test` | ошибку линтера заменяет следующая команда | предупреждает |
| `cargo test && echo OK \|\| echo FAIL` | всегда возвращает 0 | предупреждает |
| `for d in a b; do npm test; done` | учитывается только последний запуск | предупреждает |

**`set -e` не спасает:** внутри Bash-инструмента Claude Code он [не действует](https://github.com/anthropics/claude-code/issues/90611). Исключение: старый bash 3.2 из macOS, поэтому полагаться на `set -e` не стоит. `set -o pipefail` работает везде, его truexit и предлагает. Для `| head` и `| grep`, где `pipefail` может завалить успешный прогон, вывод сохраняется во временный файл, а возвращается настоящий код.

## Без Claude Code

```bash
npx github:cacawaca/truexit check "npm test | tail"
```

Код 0: ничего не скрыто. Код 1: ошибка была бы скрыта. Код 3: команду не удалось разобрать.

## Настройки

| Настройка | Что делает |
| :- | :- |
| `# truexit: ignore` в команде | пропустить эту команду |
| `TRUEXIT_EXTRA="mycli verify,./go.sh"` | считать проверками и эти команды |
| `TRUEXIT_MODE=note` | только предупреждать, не блокировать |

## Ограничения

- truexit следит за честностью кода возврата. Он не проверяет качество тестов и то, что их перезапустили после последней правки.
- `case`, функции shell и редкий синтаксис не анализируются, такие команды выполняются без изменений.
- Поддерживается только Bash, не PowerShell.

Нашли команду, на которой truexit ошибается? Создайте issue с этой командой, и она станет тестом.

<!-- family -->
## Другие инструменты

Маленькие, без зависимостей, каждый делает одно дело.

| | |
| :- | :- |
| **Экономия токенов** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) |
| **Дизайн** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Безопасность** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Код и агенты** | [agentsync](https://github.com/cacawaca/agentsync) · [diffdesk](https://github.com/cacawaca/diffdesk) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [realapi](https://github.com/cacawaca/realapi) · [winwise](https://github.com/cacawaca/winwise) |
| **Разработка ИИ-приложений** | [fakellm](https://github.com/cacawaca/fakellm) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Тексты и данные** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [readmeproof](https://github.com/cacawaca/readmeproof) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

Лицензия: MIT
