# 2server

[English](README.md) · Tiếng Việt

**Deploy và vận hành app trên máy chủ của chính bạn.** A 2found product.
Mã nguồn mở theo [Apache-2.0](LICENSE).

```sh
2srv deploy -f api/2server/deploy.yaml --apply
```

Mỗi app có một file trong repo và một lệnh để phát hành. 2server chạy trên máy
bạn hoặc trong CI, làm việc với VM qua SSH. Trên VM là Docker và Caddy.

[Bắt đầu nhanh](#bắt-đầu-nhanh) · [Tính năng](#làm-được-gì) ·
[So sánh](#so-với-công-cụ-khác) · [Giới hạn](#giới-hạn) ·
[Tài liệu](https://2found.dev/vi/docs/2server/) ·
[Website](https://2found.dev/vi/tools/2server/) ·
[GitHub](https://github.com/2found/2server)

## Dùng khi nào

Bạn có một VM, hoặc vài cái. Bạn muốn app vẫn phục vụ trong lúc phát hành, database
có backup, DNS và TLS có người lo, và khi cần thì dọn sang máy mới được. Bạn
không muốn dựng cả một hệ quản lý cluster cho chừng đó việc.

**Hợp** khi một đến vài VM là đủ và bạn làm việc bằng terminal, CI hoặc AI agent.

**Không hợp** khi bạn cần scheduler hay autoscaling, tự động failover, dashboard
trên web, hoặc phân quyền riêng cho nhiều team.

## Làm được gì

| Việc | Xem |
| --- | --- |
| Phát hành app từ một file, có HTTPS qua Cloudflare | [Bắt đầu nhanh](docs/quick-start.md) |
| Chỉ chuyển traffic khi bản mới đã sẵn sàng; quay lại bản trước bằng một lệnh | [Rollback](docs/quick-start.md#4-roll-back) |
| Chuyển sang máy chủ hoặc hệ điều hành mới, xem trước được và quay về được | [Chuyển server](docs/move-master.md) |
| Bật trang bảo trì khi đang sửa (server dùng Caddy do 2server cài) | [Bảo trì](docs/maintenance.md) |
| Xem server đang hỏng gì và sửa thế nào, không thay đổi gì trên máy; muốn thì có tin tóm tắt hằng tuần qua Discord | [Doctor](docs/doctor.md) |
| Thêm VM phụ (worker) cho app khi một máy không đủ | [Worker](docs/cluster.md) |
| Cho worker vào database qua đường mã hóa, không mở port database ra ngoài | [Nối tới database](docs/cluster.md#reach-a-database-from-a-worker) |
| Viết script hoặc giao cho agent: xem trước rồi mới chạy, mã lỗi ổn định, `--json` | [CLI contract](docs/cli-contract.md) |
| Backup Postgres lên GCS, AWS S3 hoặc kho tương thích S3, có diễn tập restore | [Backup](docs/postgres.md#backup-configuration) |
| Thêm bản Postgres chỉ đọc (reader) trên worker | [Reader](docs/postgres.md#readers) |
| Giữ VM nhẹ: không có control plane hay agent, chỉ có một service bảo mật nhỏ, fail2ban và vài timer | [Trên VM có gì chạy](docs/reliability.md#what-runs-on-your-vm) |

Bản phát hành phải trả lời được thì traffic mới chuyển sang. Secret và lịch sử
phát hành nằm trên VM của bạn. Lệnh nào thay đổi server cũng cần `--apply`.

## Bắt đầu nhanh

Từ một VM trống đến HTTPS. Chuẩn bị:

- VM chạy Debian 12/13 hoặc Ubuntu 22.04/24.04, có Python 3, SSH bằng key và
  sudo không hỏi mật khẩu.
- Container image đã push lên registry mà VM pull được.
- Domain có zone dùng nameserver của Cloudflare, và VM mở port 80, 443 cho
  Cloudflare.

[Hướng dẫn đầy đủ](docs/quick-start.md) (tiếng Anh) đi thêm lần phát hành thứ
hai, rollback, backup, và trường hợp app không có domain.

### 1. Cài đặt

Máy của bạn cần **Bun >= 1.3** và **Node >= 20**. VM thì không cần.

```sh
npm install -g @2server/cli
2srv --version
```

`2server` là alias để tương thích, chạy như `2srv`. CLI
[tự cập nhật](docs/operator-guide.md#updating-the-cli) giữa các lần chạy lệnh;
muốn tắt thì chạy `2srv upgrade --auto off`.

### 2. Cài VM

Không dùng domain thì bỏ qua token Cloudflare ở bước này (cả `--env-file`) và
lệnh `curl` ở bước 5.

SSH tay một lần bằng `ssh user@host` và kiểm tra host key, vì 2server không bao
giờ tự chấp nhận host key lạ. Sau đó, trong repo của app:

```sh
2srv init server my-server -o server.local.json
# Sửa server.local.json: ssh.host và ssh.user.
umask 077   # chỉ mình bạn đọc được file token
printf 'CLOUDFLARE_API_TOKEN=%s\n' "$TOKEN" > /private/server.env
2srv server bootstrap -f server.local.json --env-file /private/server.env --apply
```

Bootstrap cài Docker và Caddy, lưu state của server trên VM, rồi lưu thông tin
SSH vào `.2server/` (Git bỏ qua thư mục này). Đừng commit `server.local.json`.
Cách lấy token: [tạo token Cloudflare](docs/cloudflare-tokens.md).

VM mà 2server đã quản lý thì chỉ cần `2srv connect --ssh user@host`. Muốn tạo VM
bằng Terraform, xem [provisioning](docs/operator-guide.md#provisioning).

### 3. Khai báo app

```sh
2srv init app api -o api/2server/deploy.yaml
```

Sửa `spec.image`, `port`, `healthPath`, `memoryMb`, `cpus` và phần `domains`
(zone và hostname của bạn). Không dùng domain thì xóa phần `domains`. Xong thì
commit file. Secret trong file chỉ là tên tham
chiếu, giá trị nằm trên VM: xem [cấu hình App](docs/source-config.md#app-document).

### 4. Xem trước rồi phát hành

```sh
2srv validate -f api/2server/deploy.yaml   # chạy offline
2srv plan -f api/2server/deploy.yaml       # đọc VM, registry và DNS
2srv deploy -f api/2server/deploy.yaml --apply
```

`deploy` chốt digest của image, chạy bản mới song song với bản đang phục vụ, đợi
`healthPath` trả lời, chuyển traffic, rồi đẩy DNS và kiểm tra HTTPS công khai.
Bản mới không bao giờ sẵn sàng thì traffic giữ nguyên.

### 5. Kiểm tra

```sh
2srv app api get
2srv app api logs
curl -I https://api.example.com/
```

### 6. Quay lại khi cần

```sh
2srv app api rollback --apply
```

Rollback chuyển traffic về bản trước. Migration đã chạy trên database thì vẫn
giữ nguyên. Một lần phát hành hỏng cũng xóa luôn bản giữ lại cho rollback, nên
phải đợi lần phát hành sau thành công mới rollback được.

## Thêm dịch vụ

Template cũng là một app, có file riêng và phát hành y như app:

```sh
2srv init app orders-db --template postgres -o platform/orders-db.yaml
2srv secret set --app orders-db --env-file /private/orders-db.env --apply
2srv deploy -f platform/orders-db.yaml --apply
2srv app orders-db help
```

| Template | Là gì | Chạy ở |
| --- | --- | --- |
| `postgres` | PostgreSQL 18, backup, reader | VM của bạn |
| `redis` | Redis ghi append-only | VM của bạn |
| `nats` | NATS và JetStream | VM của bạn |
| `meilisearch` | [Search engine](docs/meilisearch.md) | VM của bạn |
| `monitoring` | Prometheus, cảnh báo, audit bảo mật host | VM của bạn |
| `image-proxy` | Resize ảnh qua URL có chữ ký (imgproxy) | VM của bạn |
| `cliproxy` | [AI gateway](docs/cliproxy.md) dùng tài khoản provider | VM của bạn |
| `soot` | [Soot agent runtime](docs/soot.md), bản đã chốt (preview) | VM của bạn |
| `url-shortener` | Rút gọn link; `homeUrl` là nơi `/` dẫn tới | Cloudflare Worker + D1 |
| `email-routing` | [Chuyển tiếp email đến](docs/email-routing.md) | Cloudflare |

Mỗi instance có secret và dữ liệu riêng. Dịch vụ có dữ liệu thì khởi động lại
tại chỗ khi cập nhật, không chạy blue/green.

## Lệnh hay dùng

| Việc | Lệnh |
| --- | --- |
| Liệt kê app | `2srv app` |
| Đọc log | `2srv app api logs` |
| Đổi secret, xong deploy lại file | `2srv secret set --app api --env-file /private/api.env --apply` |
| Backup cấu hình, secret và certificate | `2srv server backup --output server.age --recipient-file recipients.txt` |
| Audit host | `2srv server harden` |
| Xem trước việc chuyển sang VM mới | `2srv server move --to new.server.json` |
| Thêm worker | `2srv node add worker-1 --to worker-1.json --apply` |
| Xem help của một lệnh | `2srv help deploy` |

Dùng CI thì sửa lại [workflow GitHub Actions mẫu](examples/ci/release.yml) cho hợp:
push lên `main`, `stg` hay `dev` là phát hành lên server riêng của nhánh đó.

## Dành cho agent

Cài [skill 2server](skills/2server/SKILL.md) vào Claude Code hoặc Codex từ
marketplace của repo này: xem [cách cài](docs/agent-plugins.md).

```text
Dùng $2server:2server để kiểm tra api/2server/deploy.yaml và kết nối hiện tại.
Validate và lập kế hoạch phát hành. Báo target, các thay đổi dự kiến và
credential còn thiếu. Tác vụ này chỉ xem kế hoạch, chưa apply.
```

## Cách hoạt động

Repo giữ cấu hình bạn muốn. VM master giữ secret, lock và state đã áp dụng.
Worker chỉ giữ những gì app đặt trên nó cần, cộng một bản sao thông tin đăng nhập
registry của master.

```mermaid
flowchart LR
  Repo[File App / Domain / Zone] --> CLI[2srv]
  CLI <-->|SSH| VM[VM master: app, Caddy, dữ liệu, secret, lịch sử]
  CLI -->|SSH| W[Worker: replica của app]
  VM <-->|WireGuard| W
  CLI -->|API| CF[Cloudflare: DNS, app edge, email]
```

Không có control plane hay agent nào chạy thường trực. Trên mỗi VM chỉ có một
service bảo mật nhỏ (`2server-metadata-events`), fail2ban canh SSH và vài systemd
timer. Chúng vẫn ở lại sau `node remove` hay `server move finish`, tới khi bạn xóa VM.

## So với công cụ khác

Thông tin về công cụ khác đọc từ trang được link, ngày 2026-12-25. Nếu bạn không
muốn tự vận hành máy chủ nào, hãy chọn một nền tảng PaaS: họ lo phần máy chủ.

| | 2server | Kamal | Coolify | Dokku | k3s |
| --- | --- | --- | --- | --- | --- |
| Thứ chạy thường trực trên server | Docker, Caddy, một service bảo mật, fail2ban, vài timer; bắt đầu từ 2 GB | Docker và [kamal-proxy](https://kamal-deploy.org/docs/installation/) | Một [server dashboard](https://coolify.io/docs/get-started/installation), tối thiểu 2 core và 2 GB | Docker, nginx và Dokku; [RAM từ 1 GB](https://dokku.com/docs/getting-started/installation/) | [Control plane](https://docs.k3s.io/installation/requirements), tối thiểu 2 core và 2 GB, thêm agent |
| Nhiều server | Khai worker trong file App; Caddy trên master chia traffic | Nhiều server, [đặt sau load balancer của bạn](https://kamal-deploy.org/docs/installation/) | Mỗi server [chạy một bản riêng](https://coolify.io/docs/knowledge-base/server/multiple-servers), bạn tự thêm load balancer | Qua [scheduler k3s](https://dokku.com/docs/deployment/schedulers/k3s/) | Có, kèm scheduler |
| Database | Template; diễn tập restore cho Postgres với engine mặc định | [Accessory](https://kamal-deploy.org/docs/configuration/accessories/), quản lý tách khỏi lần phát hành | [Backup theo lịch](https://coolify.io/docs/databases/backups) cho PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse, SQLite | [Plugin chính thức](https://dokku.com/docs/community/plugins/) | Chart hoặc operator bạn tự thêm |
| Nên chọn khi | Một đến vài VM, giao cho agent hoặc làm bằng CLI | Nhiều web server giống nhau, ít database | Bạn cần dashboard web, hoặc backup cho nhiều loại database | Bạn thích plugin của nó và chỉ dùng một server | Bạn cần scheduler, tự hồi phục giữa các node, hoặc nhiều team |

## Giới hạn

- Chỉ có một master và nó chạy Caddy, database, monitoring. Master chết thì site
  ngừng.
- Không tự failover, không tự nâng reader lên làm writer, không autoscaling.
- Domain do 2server quản lý phải dùng Cloudflare.
- VM phải là Debian 12/13 hoặc Ubuntu 22.04/24.04.
- Volume và database nằm trên master. Worker chạy replica không giữ dữ liệu, và
  reader Postgres nếu bạn thêm.
- Khi chuyển server, khách thấy trang bảo trì trong lúc copy phần thay đổi cuối.
  Ba lần chuyển thử giữa các VM GCP e2-medium tạm thời, dữ liệu ít và không có
  domain, mất 41 đến 53 giây. Có domain thì cộng thêm thời gian đổi DNS, dữ liệu
  nhiều thì lâu hơn; `server move --to FILE --copy-only --apply`
  chép dữ liệu khi app vẫn chạy và in thời gian dự kiến cho dữ liệu của bạn.
- Mới thử được một phần: đổi DNS khi chuyển server chạy với Cloudflare API giả lập,
  backup tương thích S3 chạy với versitygw, workflow CI chạy tay chứ chưa chạy trên
  GitHub.
- Chưa thử: tạo VM trên AWS và reader Postgres trên VM cloud.
- Ai có quyền root hoặc Docker trên VM đều đọc được mọi secret.

Về dung lượng, xem [sizing](docs/reliability.md#sizing-the-vm): bắt đầu từ 2 GB,
và tính mỗi app hai lần vì lúc phát hành hai bản chạy cùng lúc. Backup control
state không chứa volume hay dữ liệu database: xem
[khôi phục](docs/control-state.md).

## Đọc thêm

[Tài liệu](docs/README.md) · [Changelog](CHANGELOG.md) ·
[Bảo mật](SECURITY.md) · [Roadmap](docs/roadmap.md)

## Phát triển

```sh
bun install --frozen-lockfile
bun src/cli.ts help
bun run check
node scripts/check-docs.mjs
```

Trước khi sửa code, đọc [AGENTS.md](AGENTS.md), [kiến trúc CLI](docs/ARCHITECT-CLI.md),
[phát triển](docs/development.md) và [branding](BRANDING.md).

Copyright 2026 2found. Giấy phép [Apache-2.0](LICENSE). Giấy phép không cấp quyền
dùng tên và logo 2server, 2found.
