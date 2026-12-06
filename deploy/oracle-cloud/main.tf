# AGORA98 / NT98 — Oracle Cloud Always Free Infrastructure (Terraform)
# Provisions:
#   - VCN + Internet Gateway + Route Table + Security List (22/tcp, 80/tcp, 443/tcp, 443/udp, 4199/udp)
#   - Public Subnet
#   - Always Free Ampere A1 VM (VM.Standard.A1.Flex: 4 OCPU / 24 GB RAM) running Ubuntu 24.04 aarch64
#   - cloud-init bootstrap running deploy/oracle-cloud/bootstrap-oracle-free.sh

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    oci = {
      source  = "oracle/oci"
      version = ">= 5.0.0"
    }
  }
}

provider "oci" {
  tenancy_ocid     = var.tenancy_ocid
  user_ocid        = var.user_ocid
  fingerprint      = var.fingerprint
  private_key_path = var.private_key_path
  region           = var.region
}

variable "tenancy_ocid" {
  type        = string
  description = "OCI Tenancy OCID"
}

variable "user_ocid" {
  type        = string
  description = "OCI User OCID"
}

variable "fingerprint" {
  type        = string
  description = "OCI API Key Fingerprint"
}

variable "private_key_path" {
  type        = string
  description = "Path to OCI API private PEM key"
}

variable "region" {
  type        = string
  description = "OCI Home Region (e.g. us-ashburn-1)"
}

variable "compartment_ocid" {
  type        = string
  description = "OCI Compartment OCID (can equal tenancy_ocid)"
}

variable "ssh_public_key" {
  type        = string
  description = "SSH public key string for ubuntu login"
}

variable "shape" {
  type        = string
  default     = "VM.Standard.A1.Flex"
  description = "OCI Always Free compute shape (VM.Standard.A1.Flex or VM.Standard.E2.1.Micro)"
}

variable "ocpus" {
  type        = number
  default     = 4
  description = "Always Free Ampere A1 allows up to 4 OCPUs"
}

variable "memory_in_gbs" {
  type        = number
  default     = 24
  description = "Always Free Ampere A1 allows up to 24 GB RAM"
}

variable "relay_domain" {
  type        = string
  default     = ""
  description = "Optional custom DNS hostname; leave blank to auto-use <PUBLIC_IP_DASHED>.sslip.io"
}

data "oci_identity_availability_domains" "ads" {
  compartment_id = var.tenancy_ocid
}

data "oci_core_images" "ubuntu" {
  compartment_id           = var.compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}

resource "oci_core_vcn" "agora98_vcn" {
  compartment_id = var.compartment_ocid
  cidr_blocks    = ["10.0.0.0/16"]
  display_name   = "agora98-relay-vcn"
  dns_label      = "agora98vcn"
}

resource "oci_core_internet_gateway" "agora98_igw" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agora98_vcn.id
  display_name   = "agora98-relay-igw"
  enabled        = true
}

resource "oci_core_route_table" "agora98_rt" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agora98_vcn.id
  display_name   = "agora98-relay-rt"

  route_rules {
    network_entity_id = oci_core_internet_gateway.agora98_igw.id
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
  }
}

resource "oci_core_security_list" "agora98_seclist" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agora98_vcn.id
  display_name   = "agora98-relay-seclist"

  egress_security_rules {
    protocol    = "all"
    destination = "0.0.0.0/0"
  }

  # SSH (22/tcp)
  ingress_security_rules {
    protocol = "6"
    source   = "0.0.0.0/0"
    tcp_options {
      min = 22
      max = 22
    }
  }

  # ACME HTTP-01 + TLS redirect (80/tcp)
  ingress_security_rules {
    protocol = "6"
    source   = "0.0.0.0/0"
    tcp_options {
      min = 80
      max = 80
    }
  }

  # HTTPS + SSE Blind Relay (443/tcp)
  ingress_security_rules {
    protocol = "6"
    source   = "0.0.0.0/0"
    tcp_options {
      min = 443
      max = 443
    }
  }

  # HTTP/3 QUIC (443/udp)
  ingress_security_rules {
    protocol = "17"
    source   = "0.0.0.0/0"
    udp_options {
      min = 443
      max = 443
    }
  }

  # NT98 Blind Media SFU (4199/udp)
  ingress_security_rules {
    protocol = "17"
    source   = "0.0.0.0/0"
    udp_options {
      min = 4199
      max = 4199
    }
  }
}

resource "oci_core_subnet" "agora98_subnet" {
  compartment_id    = var.compartment_ocid
  vcn_id            = oci_core_vcn.agora98_vcn.id
  cidr_block        = "10.0.1.0/24"
  display_name      = "agora98-relay-subnet"
  dns_label         = "agora98pub"
  route_table_id    = oci_core_route_table.agora98_rt.id
  security_list_ids = [oci_core_security_list.agora98_seclist.id]
}

locals {
  domain_flag = var.relay_domain != "" ? "--domain ${var.relay_domain}" : ""
  cloud_init  = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail
    curl -fsSL https://raw.githubusercontent.com/EreaderSparrow/AGORA98/main/deploy/oracle-cloud/bootstrap-oracle-free.sh -o /tmp/bootstrap-oracle-free.sh
    bash /tmp/bootstrap-oracle-free.sh ${local.domain_flag}
    rm -f /tmp/bootstrap-oracle-free.sh
  EOF
}

resource "oci_core_instance" "agora98_relay" {
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[0].name
  compartment_id      = var.compartment_ocid
  display_name        = "agora98-blind-relay"
  shape               = var.shape

  dynamic "shape_config" {
    for_each = strcontains(var.shape, "Flex") ? [1] : []
    content {
      ocpus         = var.ocpus
      memory_in_gbs = var.memory_in_gbs
    }
  }

  create_vnic_details {
    subnet_id        = oci_core_subnet.agora98_subnet.id
    assign_public_ip = true
    display_name     = "agora98-relay-vnic"
  }

  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }

  metadata = {
    ssh_authorized_keys = var.ssh_public_key
    user_data           = base64encode(local.cloud_init)
  }
}

output "public_ip" {
  value = oci_core_instance.agora98_relay.public_ip
}

output "relay_https_url" {
  value = var.relay_domain != "" ? "https://${var.relay_domain}" : "https://${replace(oci_core_instance.agora98_relay.public_ip, ".", "-")}.sslip.io"
}

output "sfu_udp_endpoint" {
  value = "${oci_core_instance.agora98_relay.public_ip}:4199"
}

output "ssh_command" {
  value = "ssh ubuntu@${oci_core_instance.agora98_relay.public_ip}"
}
