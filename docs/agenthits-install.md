# Установка AgentHits Dokploy

Эта инструкция ставит последнюю версию Dokploy из форка
`agentHits/dokploy`, ветка `AgentHits-Dev`.

Образ публикуется в GitHub Container Registry:

```text
ghcr.io/agenthits/dokploy:agenthits-dev
```

Тег `agenthits-dev` всегда указывает на последнюю сборку ветки
`AgentHits-Dev`. Для воспроизводимой установки используйте тег релиза
`agenthits-vX.Y.Z` (список — в GitHub Releases); эти теги не удаляются.

В dashboard отображаются две версии:

```text
Official: vX.Y.Z
Fork: agenthits-vX.Y.Z
```

`Official` показывает официальный Dokploy base, а `Fork` показывает сборку
AgentHits поверх этой базы. Подробнее: [AgentHits fork](agenthits-fork.md).

## Где работает

Installer сам определяет систему:

| Система | Что делает installer |
| --- | --- |
| Linux: Ubuntu, Debian, Raspbian, Fedora, CentOS, RHEL | Ставит Docker через get.docker.com (версия `DOCKER_VERSION`, по умолчанию 29.10.2; если для релиза ее нет — последнюю) |
| Linux: Rocky, Alma, Oracle, Arch, Manjaro, openSUSE, Alpine, производные Debian/RHEL | Ставит Docker пакетным менеджером дистрибутива. На Alpine сначала `apk add bash curl` |
| Linux на ARM (`aarch64`) | Дополнительно включает эмуляцию `amd64` (qemu): образ собирается только под `amd64` |
| macOS (Apple Silicon и Intel) | Ставит OrbStack (через Homebrew, если его нет) и панель в отдельную Linux-машину OrbStack |
| Windows 10/11 | `install-agenthits.ps1`: WSL2 + Ubuntu 24.04, сеть, файрвол, автозапуск; внутри тот же `install-agenthits.sh` |
| WSL2 вручную | Проверяет systemd и что `docker` не из Docker Desktop |

Общие требования:

- Свободные порты `443` и `3000`.
- Доступ к GitHub, GHCR и Docker Hub.
- На Linux-хосте с пустым Docker Swarm (1 узел, без сервисов, секретов,
  конфигов и своих overlay-сетей) installer пересоздаёт Swarm; непустой Swarm
  управляющего узла без следов Dokploy переиспользуется как есть. На macOS и
  Windows панель живет в своей Linux-машине, и Docker хоста не трогается.

По умолчанию installer использует:

```text
Dokploy: ghcr.io/agenthits/dokploy:agenthits-dev
Traefik: traefik:v3.7.23
Postgres: postgres:18.7
Redis: redis:8.10.5-alpine
```

Для `postgres:18+` installer автоматически монтирует volume в
`/var/lib/postgresql`. Ручной `sed` для Postgres больше не нужен.

## Быстрая установка

### Linux, macOS, WSL

Одна команда для всех трех. Под root на Linux скрипт работает сразу, под
обычным пользователем сам перезапускается через `sudo`. На macOS запускайте
от своего пользователя, без `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.sh | bash
```

В конце installer печатает адрес панели, обычно `http://<IP>:3000`. На VPS это
публичный IP, на macOS и в WSL — адрес компьютера в локальной сети.

### Windows

PowerShell от администратора:

```powershell
irm https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.ps1 | iex
```

## macOS (OrbStack)

`install-agenthits.sh` на macOS создает Linux-машину OrbStack `dokploy`
(Ubuntu 24.04) со своим Docker и запускает себя внутри нее. Docker и swarm
самого Mac (например, CI runners) не затрагиваются. Если OrbStack нет, он
ставится через `brew install --cask orbstack`; без Homebrew поставьте OrbStack
с https://orbstack.dev вручную.

В конце печатаются два адреса: `http://localhost:3000` на самом Mac и
`http://<IP Mac в локальной сети>:3000` для других устройств. Адрес берется
с `en0`/`en1`, а не с маршрута по умолчанию (там может быть VPN); задать его
явно можно через `LAN_IP=192.168.1.20`.

Особенности:

- На Apple Silicon панель (`amd64`) работает через Rosetta, а Postgres, Redis
  и Traefik — нативно. Холодный старт панели медленнее, чем на VPS.
- Порты `443` и `3000` OrbStack пробрасывает на Mac и в локальную сеть
  (`machines.expose_ports_to_lan`, включено по умолчанию). Если из сети
  панель не открывается, а на самом Mac открывается, выполните
  `orb restart dokploy`. Если включен файрвол macOS, OrbStack должен быть в
  списке разрешенных; installer подскажет команду, если это не так.
- Памяти OrbStack по умолчанию дает 8 ГБ на все машины и контейнеры вместе;
  панель с базой занимает около 1.5 ГБ. Лимит меняется командой
  `orb config set memory_mib <MiB>`.
- При сне Mac OrbStack ставит машины на паузу. Для сервера отключите сон.
- Shell внутри машины: `orb -m dokploy -u root`. Там работают все команды из
  разделов «Проверка» и «Если установка была прервана».
- Полное удаление вместе с данными панели: `orb delete dokploy`.

## Windows

`install-agenthits.ps1`:

1. Ставит WSL2 и Ubuntu 24.04 (`wsl --install`). Если Windows попросит
   перезагрузку, перезагрузитесь и запустите команду еще раз.
2. Дописывает в `%UserProfile%\.wslconfig` секцию `[wsl2]` с
   `networkingMode=mirrored` (WSL получает IP Windows, панель видна в
   локальной сети; нужен Windows 11 22H2+) и `vmIdleTimeout=-1`. Уже заданные
   вами значения не меняются, installer только предупредит.
3. Открывает в Hyper-V firewall для WSL входящие TCP `443`, `3000` и
   UDP `443`.
4. Проверяет, что эти порты не заняты программами Windows.
5. Создает задачу планировщика «AgentHits Dokploy WSL», которая держит WSL
   запущенным после входа в Windows: без открытой сессии WSL останавливает
   дистрибутив вместе с Docker.
6. Запускает внутри WSL `install-agenthits.sh`. Если в дистрибутиве был
   выключен systemd, installer включает его, перезапускает WSL и продолжает.

Если установлен Docker Desktop с WSL integration для этого дистрибутива,
installer остановится и попросит ее выключить: иначе панель встала бы в engine
Docker Desktop.

Образ `amd64` на x86-машине работает нативно.

### Hyper-V (сервер 24/7)

WSL работает, только пока вы залогинены в Windows. Для сервера, который
поднимается вместе с Windows без входа пользователя, поставьте Linux в
Hyper-V VM (Windows Pro/Enterprise/Education):

1. PowerShell от администратора:
   `Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All`,
   затем перезагрузка.
2. Hyper-V Manager → Virtual Switch Manager → External switch на физическом
   сетевом адаптере. Тогда VM получит свой IP в локальной сети.
3. Новая VM: Generation 2, ISO Ubuntu Server 24.04, от 4 vCPU и 8 ГБ RAM,
   диск от 60 ГБ, сеть — созданный External switch. В Security выберите
   шаблон Secure Boot «Microsoft UEFI Certificate Authority».
4. Automatic Start Action → «Always start this virtual machine
   automatically».
5. Поставьте Ubuntu с OpenSSH server. На роутере закрепите за VM постоянный
   IP (DHCP reservation): swarm привязан к адресу, который был при установке.
6. Подключитесь к VM по SSH и выполните команду для Linux.

## Установка конкретной сборки

Этот вариант удобен для тестов и rollback, потому что тег не меняется:

```bash
curl -fsSL https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.sh -o install-agenthits.sh
chmod +x install-agenthits.sh

DOKPLOY_IMAGE=ghcr.io/agenthits/dokploy:agenthits-vX.Y.Z \
DOKPLOY_RELEASE_TAG=agenthits-dev \
bash install-agenthits.sh
```

Если Swarm выбирает неправильный адрес на VPS с несколькими сетевыми
интерфейсами, задайте адрес явно:

```bash
ADVERTISE_ADDR=YOUR_PRIVATE_OR_PUBLIC_IP \
bash install-agenthits.sh
```

## Проверка

```bash
docker service ls
docker service ps dokploy --no-trunc
docker service ps dokploy-postgres --no-trunc
docker service logs --tail 120 dokploy
curl -i http://127.0.0.1:3000/api/trpc/settings.health
docker service inspect dokploy --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}'
```

Ожидаемый health response:

```json
{"result":{"data":{"json":{"status":"ok"}}}}
```

Ожидаемый image:

```text
ghcr.io/agenthits/dokploy:agenthits-dev
```

Или конкретный pinned image, если вы передали `DOKPLOY_IMAGE`.

## Обновление

Когда в `AgentHits-Dev` опубликован новый image:

```bash
curl -fsSL https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.sh -o install-agenthits.sh
chmod +x install-agenthits.sh

bash install-agenthits.sh update
```

Та же команда работает на macOS: она обновляет панель внутри машины OrbStack.
Без скачивания файла:

```bash
curl -fsSL https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.sh | bash -s update
```

Windows (PowerShell от администратора):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/agentHits/dokploy/AgentHits-Dev/install-agenthits.ps1))) update
```

`update` сначала проверяет текущий Docker service digest и metadata через
`update.sh`. Если установлен тот же image digest, команда завершается без
повторного `docker pull` и без перезапуска `dokploy`.

`update` обновляет весь стек панели, а не только её образ. Сначала скачивается
всё, что понадобится: образы Redis, Traefik и панели (закреплённые теги), образ
Postgres, если его major-версия совпадает с закреплённой, и `update.sh`. Если
что-то не скачалось, команда завершается строкой
`Pre-download failed: ... Nothing was changed.`, и ни один сервис не трогается.
Затем шаги идут в таком порядке:

1. Резервная копия Postgres: `pg_dumpall` в `DOKPLOY_BACKUP_DIR` (по умолчанию
   `/var/backups/dokploy`). Файл остаётся на хосте, доступен только root (каталог 0700, файл
   0600) и не удаляется автоматически. Делается, только если Postgres будет заменён, до любой замены.
2. Redis: `docker service update` с остановкой старой задачи до запуска новой и
   откатом при сбое. Ждёт ответа `PONG`.
3. Traefik: старый контейнер останавливается и удаляется (без переименования:
   переименование запущенного контейнера, подключенного к нескольким сетям,
   на Swarm-хосте не проходит). Перед этим installer запоминает образ и сети
   старого контейнера на хосте (кроме `bridge`). Новый контейнер создается с
   `--restart no`, подключается к `dokploy-network` и к тем же сетям и только
   после этого запускается. В течение `DOKPLOY_TRAEFIK_SETTLE` секунд (10 по умолчанию) installer раз в секунду проверяет, что он запущен и без перезапусков. Как только это перестает выполняться, обновление откатывается, не дожидаясь конца окна. В конце проверка повторяется, и только после нее ему выставляется `--restart always`. Если на любом шаге после остановки
   старого контейнера что-то не сходится, старый образ создается заново с теми
   же сетями и запускается, а команда завершается ошибкой с названием шага.
4. Postgres: только если его major-версия совпадает с закреплённой. Выполняется
   `docker service update` с остановкой старой задачи до запуска новой,
   потому что две задачи не могут работать с одним volume. Ждёт `pg_isready`.
5. Панель: `update.sh`. Ждёт `healthy`-статуса контейнера; при откате swarm или
   нездоровом статусе команда завершается с ошибкой.
6. Docker Engine: только при `DOCKER_ENGINE_UPGRADE=1` и если установленная
   версия отличается от `DOCKER_VERSION`. Включайте переменную в окружении
   команды `update`, например `DOCKER_ENGINE_UPGRADE=1 bash install-agenthits.sh update`;
   она передаётся через launcher на macOS и в Windows (WSL). По умолчанию выключено.
   Перед любыми изменениями installer сохраняет текущие пакеты Docker в
   `DOKPLOY_BACKUP_DIR/docker-rollback-<UTC>/` (каталог 0700, файлы 0600):
   `docker-ce` и `docker-ce-cli` всегда, остальные пакеты, если их версия меняется.
   Если сохранить пакеты не удалось, обновление останавливается с сообщением
   `Pre-download failed: current Docker packages for rollback. Nothing was changed.`
   Если источник Docker в `/etc/apt/sources.list.d` предназначен для другого
   релиза, обновление тоже останавливается до изменений: installer не переписывает
   источник сам. Новые пакеты скачиваются заранее, установка идёт в самом конце.
   Перезапуск демона перезапускает все сервисы swarm на хосте: live-restore к
   сервисам swarm не применяется.
   После установки installer ждёт до `DOKPLOY_DOCKER_VERIFY_TIMEOUT` секунд (120 по умолчанию), пока
   Docker Engine отвечает версией `DOCKER_VERSION`, swarm активен, `dokploy`,
   `dokploy-postgres` и `dokploy-redis` готовы, а `dokploy-traefik` запущен.
   Если установка пакетов не удалась или проверка не прошла, installer
   автоматически устанавливает сохранённые пакеты обратно, ждёт демон,
   запускает `dokploy-traefik`, проверяет старую версию и сервисы и завершает
   команду с ошибкой с указанием каталога копии. Если откат тоже не удался,
   выводятся команды для ручного отката (см. ниже).

Серверы, которые панель обновляет по SSH (раздел Components), ждут 30 секунд, пока Docker отвечает закрепленной версией. Если за это время Docker не проходит проверку, Docker откатывается сразу после истечения окна, а `dokploy-traefik` запускается снова с `--restart always`.

Смена major-версии Postgres (например, 17 → 18) этим обновлением не выполняется.
Если установленная major-версия отличается от закреплённой, installer печатает
`Postgres 17 stays. A major upgrade is a separate migration; this update does not change it.`,
не делает резервную копию, не трогает Postgres и выполняет остальные шаги.
Перенос данных между major-версиями делается отдельно (dump и restore или `pg_upgrade`).

Простой на каждом шаге равен времени остановки старой задачи (или контейнера) и
запуска новой: образы уже локальные, поэтому скачивание в простое не участвует.
Единственный шаг, который перезапускает демон Docker, — шаг 6.

Ручной откат. Для сервисов swarm: `docker service update --image <предыдущий образ> <сервис>`,
предыдущий образ печатается в логе шага. Для Traefik:
`docker rm -f dokploy-traefik`, затем создайте контейнер из предыдущего образа (он печатается в логе шага) с теми же флагами и подключите его сети: `docker network connect <сеть> dokploy-traefik`. Сети и флаги до обновления видны в `docker inspect dokploy-traefik`. Запуск: `docker start dokploy-traefik`.

Ручной откат Docker Engine, если автоматический не завершился. Каталог копии
имеет вид `DOKPLOY_BACKUP_DIR/docker-rollback-<UTC>/`, например
`/var/backups/dokploy/docker-rollback-20261008T120000Z`; подставьте свой:

```bash
apt-get install -y --allow-downgrades --no-download /var/backups/dokploy/docker-rollback-<UTC>/*.deb
systemctl start docker
docker start dokploy-traefik
docker version --format '{{.Server.Version}}'
```

Последняя команда должна показать версию Engine, которая была до обновления.
`docker start dokploy-traefik` безопасен, даже если контейнер уже запущен.

В dashboard кнопка `Check for updates` для AgentHits fork сравнивает текущий
Docker service image digest с `ghcr.io/agenthits/dokploy:agenthits-stable`.
Этот тег указывает на последний выпущенный релиз `agenthits-vX.Y.Z`, поэтому
UI ставит только релизы, а не каждую сборку ветки `AgentHits-Dev`. Если digest
отличается и релиз не старше установленной сборки, обновление через UI запускает
`docker service update` на этот образ, закреплённый по digest, а не на
официальный `dokploy/dokploy`. Тестовая панель может следить за каждой сборкой
через переменную `DOKPLOY_AGENTHITS_UPDATE_TAG=agenthits-dev` у сервиса
`dokploy`.

Обновление на конкретный immutable tag:

```bash
DOKPLOY_IMAGE=ghcr.io/agenthits/dokploy:agenthits-vX.Y.Z \
DOKPLOY_RELEASE_TAG=agenthits-dev \
bash install-agenthits.sh update
```

## Переезд панели на новый сервер

Панель шифрует часть своей базы: переменные окружения сервисов, секреты
уведомлений и deploy webhook, SSH ключи. Ключ выводится из секрета входа
`BETTER_AUTH_SECRET` (Docker secret `dokploy_auth_secret`) или из отдельного
`ENCRYPTION_KEY`, если он задан. Тем же секретом входа зашифрована
двухфакторная аутентификация. Поэтому вместе с базой на новый сервер должен
приехать и секрет.

Секрет входа есть в бэкапе панели, если выполнены оба условия:

- у S3 хранилища указаны получатели `age`
  ([как настроить](agenthits-backup-encryption.md));
- в расписании бэкапа панели включена опция `Include encryption key and auth
  secret` (по умолчанию включена).

### Порядок переезда

1. **Пока старая панель работает, получите секрет.** Обновите её: в бэкапах
   прежних версий секрета нет. Сделайте свежий бэкап панели и откройте его лог. Там
   должна быть строка `Included encryption key and auth secret in backup`. Если
   вместо неё `Skipped encryption key and auth secret`, устраните названную причину
   и повторите бэкап.

   Если обновить панель нельзя, возьмите секрет прямо с её сервера и пропустите
   шаг 3:

   ```bash
   umask 077
   C="$(docker ps -q -f label=com.docker.swarm.service.name=dokploy | head -n1)"
   docker exec "$C" sh -c 'cat "$BETTER_AUTH_SECRET_FILE" 2>/dev/null || printf %s "$BETTER_AUTH_SECRET"' > auth-secret
   docker exec "$C" sh -c 'cat "$ENCRYPTION_KEY_FILE" 2>/dev/null || printf %s "$ENCRYPTION_KEY"' > encryption-secret
   [ -s encryption-secret ] || rm encryption-secret
   ```

2. **Остановите старую панель.** Две панели с одной базой будут писать в одно
   хранилище и запускать одни и те же задания:

   ```bash
   docker service scale dokploy=0
   ```

3. **Достаньте секрет из бэкапа на своём компьютере.** Скачайте из S3 этот файл
   `webserver-backup-*.zip.age` и расшифруйте его своим закрытым ключом:

   ```bash
   umask 077
   age -d -i primary-age-key.txt -o panel.zip webserver-backup-*.zip.age
   unzip -p panel.zip auth-secret > auth-secret
   unzip -p panel.zip encryption-secret > encryption-secret
   [ -s encryption-secret ] || rm encryption-secret
   rm panel.zip
   ```

   Файл `encryption-secret` нужен, только если на старой панели был задан отдельный
   `ENCRYPTION_KEY`. Без него `unzip` пишет `caution: filename not matched`, это
   нормально. Если пуст `auth-secret`, секрета в бэкапе нет: запустите старую
   панель (`docker service scale dokploy=1`) и вернитесь к шагу 1.

4. **Установите панель на новом сервере с этим секретом** (Linux, под `root`).
   Скопируйте файл, например, в `/root/auth-secret`:

   ```bash
   DOKPLOY_AUTH_SECRET_FILE=/root/auth-secret bash install-agenthits.sh
   ```

   Если был и второй файл, добавьте
   `DOKPLOY_ENCRYPTION_KEY_FILE=/root/encryption-secret`. После установки удалите
   файлы: секрет уже лежит в Docker.

   ```bash
   # на новом сервере
   rm -f /root/auth-secret /root/encryption-secret
   # на своём компьютере, в папке из шага 3
   rm -f auth-secret encryption-secret
   ```

5. **Создайте первого пользователя и добавьте то же S3 хранилище.** Этот
   пользователь временный: восстановление заменит всю базу.

6. **Восстановите бэкап**: `Settings` → `Web Server` → `Restore`, тот же файл
   `.zip.age` и закрытый ключ `age`. До проверки архива ничего не стирается. Адрес
   нового сервера сохраняется, домен панели берётся из бэкапа.

7. **Перезапустите панель и Traefik командами на сервере.** Кнопка в браузере не сработает:
   сессия временного пользователя исчезла вместе со старой базой.

   ```bash
   docker service update --force dokploy
   docker restart dokploy-traefik
   ```

8. **Войдите прежним пользователем** и откройте `Settings` → `Web Server`. Если
   часть секретов не расшифровалась, там будет предупреждение с таблицами и
   числом строк. Затем переключите DNS домена панели на новый сервер.

### Что сделать отдельно

- Данные сервисов, которые работали на самом сервере панели, в бэкап панели не
  входят. Восстановите их базы и volumes из своих бэкапов и выполните deploy.
- Чтобы открыть терминал нового сервера из панели, добавьте её публичный ключ в
  `/root/.ssh/authorized_keys`.
- Passkey привязан к домену панели и на другом домене не сработает.
- В списке восстановления видны файлы `webserver-backup-*`. Старый архив с другим
  именем переименуйте в S3 так, чтобы имя начиналось с `webserver-backup-`.

### Если секрета нет

Панель восстановится, а сохранённые секреты прочитает по файлу
`encryption.key` из бэкапа, если он там есть. Двухфакторную аутентификацию
придётся сбросить на сервере для каждого пользователя и включить заново:

```bash
docker exec "$(docker ps -q -f label=com.docker.swarm.service.name=dokploy | head -n1)" bun dist/reset-2fa.mjs user@example.com
```

Без почты команда сбрасывает 2FA владельцу. Нечитаемые секреты панель не
отправляет на серверы и в уведомления, а показывает ошибку: введите их заново.

Бэкап с этой опцией раскрывает все секреты панели тому, у кого есть закрытый
ключ `age`. Храните ключ отдельно от хранилища.

## Если установка была прервана

Если во время первой установки нажали `Ctrl+C` или сервисы создались
частично, удалите всё, что успел создать installer, и запустите его заново.
Чужие сервисы и секреты в том же Swarm эти команды не трогают:

```bash
docker service rm dokploy dokploy-postgres dokploy-redis 2>/dev/null || true
docker rm -f dokploy-traefik 2>/dev/null || true
sleep 15 # контейнеры сервисов останавливаются не сразу
docker network rm dokploy-network 2>/dev/null || true
docker secret rm dokploy_postgres_password dokploy_auth_secret dokploy_encryption_key \
  dokploy_schedules_signing_key dokploy_deployments_signing_key 2>/dev/null || true
docker volume rm dokploy dokploy-postgres dokploy-redis 2>/dev/null || true
rm -rf /etc/dokploy
```

После этого повторите быструю установку.

Не используйте этот reset на сервере с важными данными: он удаляет volumes и
конфигурацию Dokploy.

## GHCR visibility

Для публичной установки package `ghcr.io/agenthits/dokploy` должен быть public.

Если package private, сначала выполните login на VPS:

```bash
echo "YOUR_GITHUB_TOKEN" | docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin
```

## Примечания

- Installer создает Docker secrets для Postgres, Better Auth, schedule jobs и
  deployment jobs.
- `DOKPLOY_AUTH_SECRET_FILE` и `DOKPLOY_ENCRYPTION_KEY_FILE` (только при
  `install` внутри Linux, обычный однострочный файл): создают Docker secrets
  `dokploy_auth_secret` и `dokploy_encryption_key` из файла (без хвостового
  перевода строки; `dokploy_encryption_key` монтируется в
  `/run/secrets/encryption_key` с `ENCRYPTION_KEY_FILE=/run/secrets/encryption_key`).
  В режимах `update`/`harden`, при прямом запуске `update.sh` и с хостов
  macOS/Windows (`install-agenthits.ps1`) эти переменные запрещены.
- `DOKPLOY_OFFICIAL_VERSION` по умолчанию не задаётся и берётся из
  `package.json` образа. Передавайте `DOKPLOY_OFFICIAL_VERSION` и
  `DOKPLOY_FORK_VERSION` вручную только для custom/local images.
- Dashboard update button в AgentHits fork обновляет из
  `ghcr.io/agenthits/dokploy:agenthits-stable` (последний релиз). Перевести
  кнопку на другой релиз можно ручным запуском workflow `AgentHits Stable Tag`.
- Для rollback используйте тег релиза `agenthits-vX.Y.Z`. Теги
  `agenthits-dev-<short-sha>` живут только для последних ~10 сборок: старые
  версии образа удаляет еженедельная очистка GHCR.
