---
"@docker-doctor/cli": patch
---

`no-root-user` no longer reports the .NET distroless images on Azure Linux and CBL-Mariner, such as `mcr.microsoft.com/dotnet/aspnet:9.0-azurelinux3.0-distroless`. They already run as a non-root user.
