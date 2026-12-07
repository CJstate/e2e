#!/bin/bash
#
# Provisions the review bot's Mac from a clean macOS install, so a
# replacement machine takes an hour. Run it as an admin user who can sudo,
# with FileVault off and Xcode already at /Applications/Xcode.app (copy it
# from another Mac or install it from the App Store: its download needs an
# Apple account, which this script never sees):
#
#   scripts/bot/mac/setup.sh
#   RUNNER_TOKEN=<registration token> RUNNER_URL=https://github.com/e2e-inc \
#     RUNNER_GROUP=<group> scripts/bot/mac/setup.sh
#
# Every step checks before it acts, so a second run changes nothing. The
# runner step is skipped without RUNNER_TOKEN. Reboot once at the end: the
# bot user logs in on its own and its session starts the runner.
#
# Reviews run pull request code. So the runner belongs to a standard user,
# `e2ebot`, that cannot sudo and owns nothing outside its home, and the
# machine holds no secret besides the runner's registration.

set -euo pipefail

BOT_USER=e2ebot
RUNNER_VERSION=2.338.2
# From the release notes of that version, for actions-runner-osx-arm64.
RUNNER_SHA256=25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388
# The runtime `.github/workflows/mobile.yml` pins as IOS_RUNTIME.
IOS_VERSION=26.5
RUNNER_LABELS=e2e-bot

step() { printf '\n== %s\n' "$1"; }

[ "$(uname -sm)" = "Darwin arm64" ] || { echo "expected an Apple silicon Mac" >&2; exit 1; }
[ "$(id -u)" != 0 ] || { echo "run as an admin user, not root" >&2; exit 1; }
# The login window ignores automatic login on an encrypted disk, so the bot's
# session and its runner would wait for a person after every reboot.
! fdesetup isactive >/dev/null || { echo "turn FileVault off first: automatic login needs it off" >&2; exit 1; }
[ -d /Applications/Xcode.app ] || { echo "put Xcode at /Applications/Xcode.app first" >&2; exit 1; }
sudo -v
# The runtime download outlasts sudo's five minutes.
while kill -0 $$ 2>/dev/null; do sudo -n -v; sleep 50; done &

step "Power: never sleep, start again after a power cut"
sudo pmset -a sleep 0 displaysleep 0 disksleep 0 autorestart 1 womp 1

step "Xcode"
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo xcodebuild -license accept
sudo xcodebuild -runFirstLaunch
# Lets a standard user in `_developer` attach a debugger with no password prompt.
sudo DevToolsSecurity -enable >/dev/null
xcodebuild -version

step "iOS $IOS_VERSION simulator runtime"
runtimes="$(xcrun simctl list runtimes)"
if grep -q "iOS $IOS_VERSION " <<<"$runtimes"; then
  echo "already installed"
else
  sudo xcodebuild -downloadPlatform iOS -buildVersion "$IOS_VERSION"
fi

step "Homebrew and command line tools"
if [ ! -x /opt/homebrew/bin/brew ]; then
  NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
fi
eval "$(/opt/homebrew/bin/brew shellenv)"
# Node and pnpm come from the workflow's setup actions; these are what a job
# and the nightly cleanup expect on the machine itself.
brew install --quiet gh jq

step "User $BOT_USER"
if id "$BOT_USER" >/dev/null 2>&1; then
  echo "already exists"
else
  sudo sysadminctl -addUser "$BOT_USER" -fullName "e2e bot" -password "$(openssl rand -base64 24)" -home "/Users/$BOT_USER"
  sudo createhomedir -c -u "$BOT_USER" >/dev/null
fi
if [ "$(sudo defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null)" = "$BOT_USER" ] && sudo test -f /etc/kcpassword; then
  echo "logs in automatically"
else
  # Nobody types this password: the login window reads it from
  # /etc/kcpassword, and an admin gets a shell with `sudo -iu`.
  # `sysadminctl -autologin set` fails on a managed Mac (error 22), so the
  # file is written here, in the encoding the login window expects: the
  # password XORed with a fixed key and padded to a multiple of 12 bytes.
  password="$(openssl rand -base64 24)"
  sudo dscl . -passwd "/Users/$BOT_USER" "$password"
  PASSWORD="$password" perl -e '
    my @key = (0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F);
    my @bytes = unpack("C*", $ENV{PASSWORD});
    push @bytes, (0) x (12 - @bytes % 12);
    print pack("C*", map { $bytes[$_] ^ $key[$_ % @key] } 0 .. $#bytes);
  ' | sudo tee /etc/kcpassword >/dev/null
  unset password
  sudo chmod 600 /etc/kcpassword
  sudo defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser "$BOT_USER"
fi
sudo dseditgroup -o edit -a "$BOT_USER" -t user _developer
sudo dseditgroup -o edit -d "$BOT_USER" -t user admin 2>/dev/null || true
bot() { sudo -H -u "$BOT_USER" "$@"; }
# A first login otherwise stops at the setup assistant, and a lock would
# hide the session the simulators draw in.
for pane in Accessibility ActivationLock AppStore AppearanceSetup ApplePaySetup CloudSetup LockdownMode Privacy ScreenTime \
  SiriSetup SyncSetup SyncSetup2 TermsOfAddress TouchIDSetup iCloudLoginForStorageServices; do
  bot defaults write com.apple.SetupAssistant "DidSee$pane" -bool true
done
bot defaults write com.apple.SetupAssistant SkipFirstLoginOptimization -bool true
for upsell in AgeRangeSelection Cloud Diagnostics GlassTintUpsell iCloudStorageServices Intelligence Siri Sync; do
  bot defaults write com.apple.SetupAssistant "LastSeen${upsell}ProductVersion" "$(sw_vers -productVersion)"
done
bot defaults write com.apple.SetupAssistant LastSeenBuddyBuildVersion "$(sw_vers -buildVersion)"
bot defaults -currentHost write com.apple.screensaver idleTime -int 0
bot defaults write com.apple.screensaver askForPassword -int 0
if ! bot grep -q homebrew "/Users/$BOT_USER/.zprofile" 2>/dev/null; then
  echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' | bot tee -a "/Users/$BOT_USER/.zprofile" >/dev/null
fi

step "Actions runner"
runner="/Users/$BOT_USER/actions-runner"
if [ -z "${RUNNER_TOKEN:-}" ]; then
  echo "no RUNNER_TOKEN: skipped"
else
  if bot test -f "$runner/.runner"; then
    echo "already registered"
  else
    : "${RUNNER_URL:?RUNNER_URL is the organization or repository the runner joins}"
    archive="$(mktemp -d)/runner.tar.gz"
    curl -fsSL -o "$archive" "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-osx-arm64-$RUNNER_VERSION.tar.gz"
    echo "$RUNNER_SHA256  $archive" | shasum -a 256 -c -
    bot mkdir -p "$runner"
    bot tar -xz -C "$runner" < "$archive"
    rm -f "$archive"
    # The token is good for an hour and for one registration. The runner
    # keeps the PATH it is configured with for every job, and a LaunchAgent
    # reads no shell profile, so Homebrew has to be on it here.
    bot env -C "$runner" "PATH=$PATH" ./config.sh --unattended --url "$RUNNER_URL" --token "$RUNNER_TOKEN" \
      --name "$(scutil --get LocalHostName)" --labels "$RUNNER_LABELS" ${RUNNER_GROUP:+--runnergroup "$RUNNER_GROUP"}
  fi
  # A LaunchAgent, not a daemon: the runner has to live in the GUI session
  # for a simulator to have a screen. It loads at the user's next login.
  # Checked apart from the registration, so a run that failed between the
  # two finishes here.
  if bot sh -c 'ls "$HOME"/Library/LaunchAgents/actions.runner.*.plist >/dev/null 2>&1'; then
    echo "service already installed"
  else
    bot env -C "$runner" ./svc.sh install
  fi
fi

step "Done"
echo "Reboot (sudo shutdown -r now), then check that $BOT_USER is logged in: who"
