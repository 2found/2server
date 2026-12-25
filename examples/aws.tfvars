# Sample inputs for `2srv provision aws`. Copy it somewhere private, edit, then:
#   2srv provision aws /absolute/path/server.tfvars --output server.local.json --ssh-user admin
# The first run only plans. Add --apply to create the VM. Keep the path: it names
# the Terraform state. Variables and defaults are in terraform/aws/main.tf.
# Debian AMIs log in as admin, Ubuntu AMIs as ubuntu.
name           = "two-server"
region         = "ap-southeast-1"
instance_type  = "t3.small"
ami_id         = "ami-REPLACE_WITH_DEBIAN_OR_UBUNTU_AMD64"
ssh_public_key = "ssh-ed25519 AAAA... you@example.com"
# Your own public address; SSH is never open to everyone.
ssh_cidrs = ["203.0.113.7/32"]
