# Laptop and Access Policy – Sahyadri Cloud Labs

*Fictional company used for the aws-genai-pocs RAG demo. Effective 1 April 2026.*

## Company laptops

Engineers receive a laptop with 32 GB RAM; other roles receive 16 GB. Laptops are refreshed every **3 years**. A broken laptop is replaced within **2 working days** by the IT service desk.

Full-disk encryption and the endpoint agent must stay enabled. Disabling either one is a security incident.

## Passwords and MFA

- Single sign-on (SSO) passwords must be at least **14 characters** and are not rotated on a schedule; they are changed only when a compromise is suspected.
- Multi-factor authentication is mandatory for SSO, email, cloud consoles and source control. Hardware security keys are required for production cloud access.

## Cloud account access

Production AWS and GCP access is granted through SSO groups only. No long-lived access keys are allowed for humans. Access requests are raised in the IT portal and need manager plus system-owner approval. Production access is reviewed every **90 days**; unused access is removed automatically after 60 days.

## Personal devices

Personal phones may access email and chat only through the managed work profile. Personal laptops must never be used to access customer data or production systems.

## Lost or stolen devices

Report a lost or stolen device to security@sahyadri.example within **1 hour** of noticing. IT wipes the device remotely.

## Software installation

Developers may install open-source tools from approved package managers. Anything that processes customer data needs a security review first.
