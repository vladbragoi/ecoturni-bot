output "instance_name" {
  description = "Provisioned GCP Always Free VM name."
  value       = google_compute_instance.whatsapp_bridge.name
}

output "zone" {
  description = "Zone where the VM is running."
  value       = google_compute_instance.whatsapp_bridge.zone
}

output "ssh_command" {
  description = "Command to connect via gcloud SSH and inspect the WhatsApp QR code in Docker logs."
  value       = "gcloud compute ssh ${google_compute_instance.whatsapp_bridge.name} --zone=${google_compute_instance.whatsapp_bridge.zone} --project=${var.gcp_project_id} --command='sudo docker compose -f /opt/ecoturni-bot/whatsapp-bridge/docker-compose.yml logs -f'"
}
