// Builds a Google Colab (Python) cell. The user types their OWN seed into getpass inside
// their OWN Colab; it becomes a temporary encrypted keystore there and is deleted at the end.
// Nothing is ever sent to this website or anywhere else.
const py = (s) => JSON.stringify(String(s));

export const MK_JS = `const {Keyring}=require("@polkadot/keyring");const {cryptoWaitReady}=require("@polkadot/util-crypto");const fs=require("fs");
(async()=>{await cryptoWaitReady();const p=new Keyring({type:"sr25519",ss58Format:42}).addFromUri(process.env.FVH_SEED.trim());
if(process.env.FVH_EXPECT&&p.address!==process.env.FVH_EXPECT){console.error("ADDRESS_MISMATCH "+p.address);process.exit(3)}
fs.writeFileSync(process.env.FVH_OUT,JSON.stringify(p.toJson(process.env.FVH_PW)),{mode:0o600});console.log(p.address)})().catch(e=>{console.error("KEY_ERROR "+e.message);process.exit(2)})`;

export function buildColabScript({ miner, name, endpoint, model, maxFlop, address }) {
  return `# FLOP Voucher Helper — one paid inference session + faucet refill (FLOP TESTNET ONLY, unofficial)
# Paste into a new Google Colab cell and press Run.
# Your seed phrase is typed into a hidden box, used only inside THIS notebook to make a
# temporary encrypted keystore, and deleted at the end. It is never sent anywhere.
MINER      = ${py(miner)}   # ${name}
ENDPOINT   = ${py(endpoint)}
MODEL      = ${py(model)}
MAX_FLOP   = ${py(maxFlop)}   # escrow: ALL of it goes to the miner -> you earn the same number of vouchers
EXPECTED   = ${py(address)}   # the wallet you connected; leave "" to skip this safety check
PROMPT     = "Say hello in one short sentence."

import getpass, os, secrets, shlex, shutil, subprocess, tempfile
MK_JS = ${py(MK_JS)}
def sh(cmd, env=None, check=True):
    r = subprocess.run(cmd, shell=True, env=env, capture_output=True, text=True)
    out = "\\n".join(l for l in ((r.stdout or "") + (r.stderr or "")).splitlines() if "API-WS" not in l and "RPC-CORE" not in l)
    if check and r.returncode != 0: raise RuntimeError(out[-3000:])
    return out

print("1/5 Installing Node 22 + FLOP CLI 0.10.8 (1-2 min)...")
if "v22" not in sh("node -v || true", check=False):
    sh("curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null && apt-get install -y nodejs >/dev/null")
os.makedirs("/content/flop", exist_ok=True)
sh("cd /content/flop && (test -f package.json || npm init -y >/dev/null) && npm i --silent @flop-labs/cli@0.10.8")
FLOP_BIN = "/content/flop/node_modules/.bin/flop"

work = tempfile.mkdtemp(); os.chmod(work, 0o700)
ks, pw = os.path.join(work, "ks.json"), secrets.token_hex(24)
open(os.path.join(work, "mk.cjs"), "w").write(MK_JS)
try:
    seed = getpass.getpass("2/5 Type your TESTNET wallet seed phrase (hidden; stays in this notebook): ")
    env = dict(os.environ, FVH_SEED=seed, FVH_PW=pw, FVH_OUT=ks, FVH_EXPECT=EXPECTED, NODE_PATH="/content/flop/node_modules")
    try:
        addr = sh(f"node {work}/mk.cjs", env=env).strip().splitlines()[-1]
    except RuntimeError as e:
        raise SystemExit("That seed doesn't match the wallet you connected on the website (or isn't valid). Nothing was spent." if "ADDRESS_MISMATCH" in str(e) else "Couldn't read that seed phrase. Nothing was spent.")
    finally:
        seed = None; env = None
    run_env = dict(os.environ, FVH_PW=pw, FLOP_INDEXER_URL="https://flopmesh.com")
    FLOP = f"{FLOP_BIN} --network testnet --keystore {ks} --password-env FVH_PW"
    print("3/5 Wallet", addr, "- balance:")
    print(sh(f"timeout 180 {FLOP} balance {addr} --json", env=run_env, check=False)[-600:])
    if input(f"4/5 Spend {MAX_FLOP} FLOP on miner {MINER[:8]}... -> earn {MAX_FLOP} vouchers? Type YES: ").strip() == "YES":
        print("Running the session (usually 1-5 min, can take up to ~20)...")
        print(sh(f"timeout 1500 {FLOP} session run --via auto --miner {MINER} --endpoint {ENDPOINT} --model {MODEL} "
                 f"--max-flop {MAX_FLOP} --max-duration 1200 --max-tokens 128 --prompt {shlex.quote(PROMPT)} --json", env=run_env, check=False)[-4000:])
    else:
        print("Skipped the spend. Nothing was paid.")
    if input("5/5 Claim the faucet refill now (free, max 10 FLOP per 24 h)? Type YES: ").strip() == "YES":
        print(sh(f"timeout 180 {FLOP} faucet request --json", env=run_env, check=False)[-2000:])
    print("Balance now:"); print(sh(f"timeout 180 {FLOP} balance {addr} --json", env=run_env, check=False)[-600:])
finally:
    shutil.rmtree(work, ignore_errors=True)
    print("Temporary keystore deleted.")
`;
}
