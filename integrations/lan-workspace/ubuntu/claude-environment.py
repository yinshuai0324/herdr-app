"""Install the signed-in Ubuntu user's Claude credential from standard input."""
import os
import pwd
import subprocess
import sys
import tempfile
from pathlib import Path


def replace_file(path, contents, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(contents)
            tmp.flush()
            os.fchmod(tmp.fileno(), mode)
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def install(username, token):
    uid = pwd.getpwnam(username).pw_uid
    if not uid or os.environ.get("SUDO_USER") != username:
        raise ValueError("guest user mismatch")
    if len(token) > 65536 or any(byte < 32 or byte == 127 for byte in token):
        raise ValueError("invalid credential")

    directory = Path("/var/lib/duodian-account")
    credential = directory / "claude-oauth.cred"
    profile = Path("/etc/profile.d/duodian-claude.sh")
    unset = b"unset CLAUDE_CODE_OAUTH_TOKEN\n"
    if not token:
        credential.unlink(missing_ok=True)
        replace_file(profile, unset, 0o644)
        return

    directory.mkdir(mode=0o700, exist_ok=True)
    encrypted = subprocess.run(
        ["/usr/bin/systemd-creds", "encrypt", "--with-key=host", "--name=claude-oauth-token", "-", "-"],
        input=token, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10,
    ).stdout
    # Keep the shell program independent of the token, including shell metacharacters.
    hook = f"""if [ "$(/usr/bin/id -u)" = '{uid}' ]; then
    {{
        case $- in *x*) set +x; _duodian_restore_trace=1 ;; esac
        if CLAUDE_CODE_OAUTH_TOKEN="$(/usr/bin/sudo -n -- /usr/bin/systemd-creds decrypt --name=claude-oauth-token {credential} -)"; then
            export CLAUDE_CODE_OAUTH_TOKEN
        else
            unset CLAUDE_CODE_OAUTH_TOKEN
        fi
        if [ "${{_duodian_restore_trace:-}}" = 1 ]; then unset _duodian_restore_trace; set -x; fi
    }} 2>/dev/null
fi
"""
    replace_file(credential, encrypted, 0o600)
    replace_file(profile, unset + hook.encode(), 0o644)


if __name__ == "__main__":
    try:
        install(sys.argv[1], sys.stdin.buffer.read(65537))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit("无法设置 Claude 登录凭据，请重试。")
