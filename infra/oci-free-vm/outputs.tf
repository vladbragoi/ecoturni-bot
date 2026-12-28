output "instance_public_ip" {
  description = "Public IPv4 address of the OCI Always Free VM."
  value       = oci_core_instance.whatsapp_bridge.public_ip
}

output "suggested_bridge_url" {
  description = "Suggested HTTPS WHATSAPP_BRIDGE_URL to configure on GitHub Secrets / Cloudflare Worker."
  value = (
    var.exposure_mode == "caddy"
    ? "https://${var.bridge_domain != "" ? var.bridge_domain : "wa-${replace(oci_core_instance.whatsapp_bridge.public_ip, ".", "-")}.sslip.io"}"
    : var.exposure_mode == "tunnel"
    ? "https://<your-cloudflare-tunnel-hostname>"
    : "Check container logs: docker logs ecoturni-cloudflared-quick"
  )
}

output "ssh_command" {
  description = "Command to connect to the VM via SSH."
  value       = "ssh ubuntu@${oci_core_instance.whatsapp_bridge.public_ip}"
}

output "qr_logs_command" {
  description = "Command to display the WhatsApp QR code on first boot."
  value       = "ssh ubuntu@${oci_core_instance.whatsapp_bridge.public_ip} 'sudo docker logs -f ecoturni-whatsapp-bridge'"
}
