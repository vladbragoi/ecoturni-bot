terraform {
  required_version = ">= 1.8.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.19"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "cloudflare" {
  # Uses CLOUDFLARE_API_TOKEN environment variable by default.
  # Never hardcode API tokens in .tf or .tfvars files committed to Git.
  api_token = var.cloudflare_api_token != "" ? var.cloudflare_api_token : null
}
