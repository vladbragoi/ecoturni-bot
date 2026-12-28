output "instance_name" {
  description = "Provisioned GCP Always Free VM name."
  value       = google_compute_instance.whatsapp_bridge.name
}

output "zone" {
  description = "Zone where the VM is running."
  value       = google_compute_instance.whatsapp_bridge.zone
}

output "instance_public_ip" {
  description = "Public IPv4 address of the GCP Always Free VM."
  value       = google_compute_instance.whatsapp_bridge.network_interface[0].access_config[0].nat_ip
}

output "suggested_bridge_url" {
  description = "Suggested HTTPS WHATSAPP_BRIDGE_URL to configure on GitHub Secrets / Cloudflare Worker."
  value = (
    var.exposure_mode == "caddy"
    ? "https://${var.bridge_domain != "" ? var.bridge_domain : "wa-${replace(google_compute_instance.whatsapp_bridge.network_interface[0].access_config[0].nat_ip, ".", "-")}.sslip.io"}"
    : var.exposure_mode == "tunnel"
    ? "https://<your-cloudflare-tunnel-hostname>"
    : "Check container logs: sudo docker logs ecoturni-cloudflared-quick"
  )
}

output "ssh_command" {
  description = "Command to connect via gcloud SSH and inspect the WhatsApp QR code in Docker logs."
  value       = "gcloud compute ssh ${google_compute_instance.whatsapp_bridge.name} --zone=${google_compute_instance.whatsapp_bridge.zone} --project=${var.gcp_project_id} --command='sudo docker compose -f /opt/ecoturni-bot/whatsapp-bridge/docker-compose.yml logs -f'"
}
