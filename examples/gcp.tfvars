# Sample inputs for `2srv provision gcp`. Copy it somewhere private, edit, then:
#   2srv provision gcp /absolute/path/server.tfvars --output server.local.json
# The first run only plans. Add --apply to create the VM. Keep the path: it names
# the Terraform state. Variables and defaults are in terraform/gcp/*.tf.
project      = "your-gcp-project-id"
name         = "two-server"
region       = "asia-southeast1"
zone         = "asia-southeast1-a"
machine_type = "e2-small"
disk_gb      = 30
image        = "debian-cloud/debian-12"
