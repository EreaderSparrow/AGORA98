# AGORA98 / NT98 — Oracle Cloud Always Free Relay Stack ($0/month)

Run the full Rust Blind Relay (`nt98-relayd` HTTPS/SSE) + Blind Media SFU (`nt98-sfud` UDP `:4199`) + automatic Let's Encrypt TLS (`caddy`) 24/7 for **$0/month** on Oracle Cloud's Always Free tier (up to 4 Ampere Arm OCPUs, 24 GB RAM, 10 TB/month outbound bandwidth).

## Option A: One-Command Deploy to an Existing Ubuntu VM

1. In Oracle Cloud Console -> **Networking -> Virtual Cloud Networks -> Security Lists**, add Ingress Rules for `0.0.0.0/0`:
   - `80/tcp` (ACME TLS HTTP-01)
   - `443/tcp` (HTTPS + SSE Blind Relay)
   - `443/udp` (HTTP/3 QUIC)
   - `4199/udp` (`nt98-sfud` Blind Media SFU)

2. From your local repository root, deploy, verify, bake `VITE_DEFAULT_RELAY_URL` into `.env.production`, and rebuild the frontend:

```bash
./scripts/deploy-free-relay.sh --oracle ubuntu@<PUBLIC_IP> --ssh-key ~/.ssh/id_ed25519
```

*(Zero custom domain needed: `bootstrap-oracle-free.sh` automatically configures Let's Encrypt TLS for `https://<PUBLIC_IP_DASHED>.sslip.io`, or pass `--domain relay.example.com`.)*

## Option B: Provision VM + Firewall + Services with Terraform

```bash
cd deploy/oracle-cloud
terraform init
terraform apply \
  -var="tenancy_ocid=ocid1.tenancy..." \
  -var="user_ocid=ocid1.user..." \
  -var="fingerprint=aa:bb:..." \
  -var="private_key_path=~/.oci/oci_api_key.pem" \
  -var="region=us-ashburn-1" \
  -var="compartment_ocid=ocid1.compartment..." \
  -var="ssh_public_key=$(cat ~/.ssh/id_ed25519.pub)"
```

Terraform outputs `relay_https_url` and `sfu_udp_endpoint`, then you can point the frontend at it with:

```bash
./scripts/deploy-free-relay.sh --set-url "$(terraform -chdir=deploy/oracle-cloud output -raw relay_https_url)"
```

## Option C: Docker Compose Stack (Building from Source)

```bash
export RELAY_DOMAIN="$(curl -s ifconfig.me | tr '.' '-').sslip.io"
cd deploy/oracle-cloud
docker compose up -d --build
```

## Verification & Hardening Checks

```bash
# On the server:
sudo systemctl status nt98-relayd nt98-sfud caddy
/usr/local/bin/nt98-relayd --self-test
/usr/local/bin/nt98-sfud --self-test

# From anywhere:
curl -fsSL https://<PUBLIC_IP_DASHED>.sslip.io/health
curl -fsSL https://<PUBLIC_IP_DASHED>.sslip.io/v1/blind/inspect
```

Oracle Cloud Ubuntu images ship with a catch-all `iptables INPUT REJECT` rule; `bootstrap-oracle-free.sh` automatically inserts `ACCEPT` rules ahead of `REJECT` for `80/tcp`, `443/tcp`, `443/udp`, and `4199/udp` and persists them with `netfilter-persistent save`.
