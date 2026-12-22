# Backup Encryption with age

Dokploy encrypts database, compose, volume, and panel (web-server) backups with post-quantum [age](https://github.com/FiloSottile/age) (`v1.4.0`) before uploading them to S3.

The panel only stores **public** recipient keys (`age1pq1...`). Private keys (`AGE-SECRET-KEY-PQ-1...`) never leave your custody, are never stored in the panel's database or files, and are only supplied once in memory when restoring an encrypted backup.

## 1. Install official age v1.4.0 on your workstation

> **Warning:** Do **not** run `apt install age` on Debian 13 (trixie) or Ubuntu 24.04 / 26.04 LTS. Those repositories ship `age` 1.2.1 (or older), which does not support post-quantum (`age1pq1...` / `AGE-SECRET-KEY-PQ-1...`) keys and cannot decrypt backups created by Dokploy.

Install the official static binary (`v1.4.0` or newer):

- **macOS (Homebrew):**
  ```sh
  brew install age
  age --version
  ```
- **Linux / Windows:** download `age-v1.4.0-<os>-<arch>.tar.gz` (or `.zip`) from <https://github.com/FiloSottile/age/releases/tag/v1.4.0>, verify its SHA-256 checksum (or run `gh attestation verify`), and place `age` and `age-keygen` on your `PATH`.
- **Independent fallback tool:** [rage](https://github.com/str4d/rage) `>= 0.13.0` supports the same post-quantum format (`rage -d -i key.txt ...`).

## 2. Generate two post-quantum key pairs

Always configure **at least two** recipients: a primary key and an offline backup key stored separately. Losing all private keys makes encrypted backups permanently unrecoverable.

```sh
# Primary key
age-keygen -o primary-age-key.txt

# Offline backup key
age-keygen -o backup-age-key.txt
```

In `age` `v1.4.0`, `age-keygen` generates post-quantum keys (`age1pq1...` / `AGE-SECRET-KEY-PQ-1...`) by default. To print the public key of an existing key file at any time:

```sh
age-keygen -y primary-age-key.txt
```

Store `primary-age-key.txt` and `backup-age-key.txt` offline (for example, in a password manager and an offline encrypted archive) alongside a copy of the `age` binary for your OS.

## 3. Configure recipients on an S3 Destination

1. Open **Settings → S3 Destinations** and edit (or create) your S3 destination.
2. Paste your `age1pq1...` public keys into **age Encryption Recipients**, one per line (up to 16 recipients; `#` comment lines are allowed):
   ```text
   # Primary key
   age1pq1...
   # Offline backup key
   age1pq1...
   ```
3. Save the destination. Dokploy validates every recipient by invoking `/usr/local/bin/age` with `AGE_PQC_REQUIRED=YES`. Classic `age1...` keys and mixed recipient lists are rejected.

Once recipients are configured:
- New backups of databases, compose databases, volumes, and the panel itself are encrypted before upload and saved with an `.age` suffix (`.sql.gz.age`, `.bson.gz.age`, `.tar.age`, `.zip.age`).
- Panel (web-server) backups also carry what a new host needs to read the panel's secrets: `encryption.key`, the sign-in secret `auth-secret` and, if one is set, `encryption-secret`. They are included only when the destination has `age` recipients **and** the schedule's **Include encryption key and auth secret** option is on (the default), so whoever holds the private key can open everything the panel stores.
- Remote servers without `/usr/local/bin/age` `v1.4.0` install it automatically (from GitHub with SHA-256 verification, or by uploading the panel's bundled binary over SSH if GitHub is unreachable). If installation fails, the backup fails and never uploads plaintext data.
- Retention ("keep the latest N") counts old plaintext backups and new `.age` backups together so older unencrypted files age out naturally.

## 4. Restore an encrypted backup

### Through the Dokploy UI

1. Open the **Restore** dialog for your database, compose service, volume, or panel (**Settings → Web Server**).
2. Select a `.age` backup file.
3. Paste your `AGE-SECRET-KEY-PQ-1...` private key into the hidden **age Decryption Private Key** field and complete sensitive action verification.
4. Dokploy stages the key once over HTTPS in server memory (10-minute TTL, single use, bound to your browser session) and streams it to `/usr/local/bin/age -d` over `stdin` only.
5. The archive is fully decrypted and validated before any destructive database or Docker volume operation begins; a wrong key or corrupted archive leaves existing data untouched.

### Manual decryption without the panel

Download the `.age` object from S3 (via `rclone`, the S3 console, or the backup file download link) and decrypt it on your workstation with official `age` `v1.4.0`:

```sh
# Verify the key file matches a configured recipient
age-keygen -y primary-age-key.txt

# Decrypt a database dump
age -d -i primary-age-key.txt -o backup.sql.gz backup.sql.gz.age
gunzip backup.sql.gz

# Decrypt a volume backup
age -d -i primary-age-key.txt -o volume.tar volume.tar.age

# Decrypt a panel backup
age -d -i primary-age-key.txt -o webserver-backup.zip webserver-backup.zip.age
unzip webserver-backup.zip
```

### Moving the panel to a new host

Two-factor authentication and the panel's stored secrets depend on the old panel's sign-in secret, so install the new panel with it. Take it out of the decrypted backup:

```sh
umask 077
unzip -p webserver-backup.zip auth-secret > auth-secret
# Only if the old panel had its own ENCRYPTION_KEY
unzip -p webserver-backup.zip encryption-secret > encryption-secret
```

Then run the installer on the new host with `DOKPLOY_AUTH_SECRET_FILE` (and `DOKPLOY_ENCRYPTION_KEY_FILE`), restore the same backup in the new panel and delete the files. [agenthits-install.md](agenthits-install.md) lists every step.
