"""Upload the VSIX to the VM, install it into code-server, and preconfigure a self-connect host.

Requires SSH_HOST, SSH_USER, SSH_PASSWORD environment variables.
"""
import base64
import json
import os
import sys
from pathlib import Path
from vm import run, connect, HOST, USER, PASSWORD

ROOT = Path(__file__).resolve().parent.parent
VERSION = "0.3.0"
LOCAL_VSIX = ROOT / "dist" / f"hslab.codeserver-ssh-bridge-{VERSION}.vsix"
REMOTE_VSIX = f"/tmp/hslab.codeserver-ssh-bridge-{VERSION}.vsix"
SETTINGS = f"/home/{USER}/.local/share/code-server/User/settings.json"

client = connect()
sftp = client.open_sftp()
sftp.put(str(LOCAL_VSIX), REMOTE_VSIX)
print("UPLOADED", REMOTE_VSIX, LOCAL_VSIX.stat().st_size, "bytes")
sftp.close()
client.close()

commands = [
    "/usr/local/bin/code-server --uninstall-extension hslab.codeserver-ssh-bridge || true",
    "/usr/local/bin/code-server --install-extension " + REMOTE_VSIX,
    "/usr/local/bin/code-server --list-extensions --show-versions",
    "mkdir -p " + os.path.dirname(SETTINGS),
]
for cmd in commands:
    rc, out, err = run(cmd)
    print(f"[{rc}] {cmd}\n{out}{err}")
    if rc != 0:
        sys.exit(rc)

rc, out, err = run(f"cat {SETTINGS} 2>/dev/null || echo '{{}}'")
if rc != 0:
    sys.exit(rc)
try:
    settings = json.loads(out.strip() or "{}")
except json.JSONDecodeError:
    settings = {}

settings["sshBridge.connections"] = [
    {
        "name": "local-vm",
        "host": HOST,
        "port": 22,
        "username": USER,
        "password": PASSWORD,
    }
]
settings["sshBridge.defaultHost"] = "local-vm"

payload = json.dumps(settings, ensure_ascii=False, indent=2)
encoded = base64.b64encode(payload.encode("utf-8")).decode("ascii")
rc, out, err = run("echo " + encoded + " | base64 -d > " + SETTINGS)
print("SETTINGS WRITE RC", rc, out, err)
if rc != 0:
    sys.exit(rc)

locale_path = os.path.join(os.path.dirname(SETTINGS), "locale.json")
locale_payload = base64.b64encode(b'{"locale":"zh-cn"}\n').decode("ascii")
rc, out, err = run("echo " + locale_payload + " | base64 -d > " + locale_path)
print("LOCALE WRITE RC", rc, out, err)
if rc != 0:
    sys.exit(rc)

rc, out, err = run(
    "systemctl restart code-server && sleep 4 && systemctl is-active code-server "
    "&& curl -sS -m 5 -o /dev/null -w 'HEALTHZ=%{http_code}\\n' http://127.0.0.1:8080/healthz",
    sudo=True,
)
print("RESTART:", out, err)
if rc != 0:
    sys.exit(rc)
