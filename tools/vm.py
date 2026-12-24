"""Helper for non-interactive SSH/SFTP access to the target VM."""
import base64
import os
import sys
import paramiko

HOST = os.environ.get("SSH_HOST", "")
USER = os.environ.get("SSH_USER", "")
PASSWORD = os.environ.get("SSH_PASSWORD", "")
if not (HOST and USER and PASSWORD):
    raise SystemExit("Set SSH_HOST, SSH_USER and SSH_PASSWORD environment variables")


def connect():
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(HOST, username=USER, password=PASSWORD, timeout=15)
    return client


def run(command, timeout=600, sudo=False):
    client = connect()
    try:
        if sudo:
            encoded = base64.b64encode(command.encode("utf-8")).decode("ascii")
            command = (
                "echo " + PASSWORD + " | sudo -S -p '' bash -lc "
                "\"echo " + encoded + " | base64 -d | bash\""
            )
        stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
        out = stdout.read().decode("utf-8", errors="replace")
        err = stderr.read().decode("utf-8", errors="replace")
        code = stdout.channel.recv_exit_status()
        return code, out, err
    finally:
        client.close()


if __name__ == "__main__":
    cmd = sys.argv[1]
    is_sudo = "--sudo" in sys.argv[2:]
    rc, out, err = run(cmd, sudo=is_sudo)
    sys.stdout.write(out)
    if err:
        sys.stderr.write(err)
    sys.exit(rc)
