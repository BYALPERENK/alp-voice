"""Fixed test vectors for protocol/ (UYELIK §3.2), from an implementation independent of the
Rust crate: Python `cryptography` (OpenSSL) for Ed25519/HKDF/HMAC/ChaCha20-Poly1305, and the
field sequence, HChaCha20, Crockford Base32 and codes written here from the design text.

    python protocol/tools/vectors.py protocol/tests/vectors.json

tests/vectors.rs checks the Rust crate against the JSON. Once a release uses these formats the
JSON must not change.
"""
import base64, hashlib, hmac, json, struct, sys, zlib

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives import serialization


def fields(kind, *items):
    out = b"ALPVOICE/1/" + kind.encode("ascii") + b"\x00"
    for f in items:
        out += struct.pack(">I", len(f)) + f
    return out


def u32(n):
    return struct.pack(">I", n)


def hkdf(ikm, info):
    return HKDF(algorithm=SHA256(), length=32, salt=None, info=info.encode("ascii")).derive(ikm)


def ed_priv(seed32):
    return Ed25519PrivateKey.from_private_bytes(seed32)


def ed_pub(priv):
    return priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def sha256(b):
    return hashlib.sha256(b).digest()


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


# ---------- HChaCha20 / XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha) ----------

def _rotl(v, c):
    return ((v << c) & 0xFFFFFFFF) | (v >> (32 - c))


def _qr(s, a, b, c, d):
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF; s[d] = _rotl(s[d] ^ s[a], 16)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF; s[b] = _rotl(s[b] ^ s[c], 12)
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF; s[d] = _rotl(s[d] ^ s[a], 8)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF; s[b] = _rotl(s[b] ^ s[c], 7)


def hchacha20(key, nonce16):
    s = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]
    s += list(struct.unpack("<8I", key)) + list(struct.unpack("<4I", nonce16))
    for _ in range(10):
        _qr(s, 0, 4, 8, 12); _qr(s, 1, 5, 9, 13); _qr(s, 2, 6, 10, 14); _qr(s, 3, 7, 11, 15)
        _qr(s, 0, 5, 10, 15); _qr(s, 1, 6, 11, 12); _qr(s, 2, 7, 8, 13); _qr(s, 3, 4, 9, 14)
    return struct.pack("<8I", *(s[0:4] + s[12:16]))


def xchacha_seal(key, nonce24, msg, aad):
    sub = hchacha20(key, nonce24[:16])
    return ChaCha20Poly1305(sub).encrypt(b"\x00" * 4 + nonce24[16:], msg, aad)


# Self-check against the draft's HChaCha20 test vector (section 2.2.1).
assert hchacha20(bytes(range(32)), bytes.fromhex("000000090000004a0000000031415927")).hex() == (
    "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc"
)

# ---------- Crockford Base32 ----------

ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def crockford(data):
    n = int.from_bytes(data, "big")
    bits = len(data) * 8
    assert bits % 5 == 0
    return "".join(ALPHABET[(n >> (bits - 5 * (i + 1))) & 31] for i in range(bits // 5))


# ---------- fixed inputs ----------

ADDR = b"ornek.com"
SEED = bytes(range(16))
DEVICE_SEED = bytes(range(0x20, 0x40))
PEER_SEED = bytes(range(0x70, 0x80))
PEER_DEVICE_SEED = bytes(range(0x80, 0xA0))
GEN = 3        # not 1, so a hard-coded generation would be caught
PEER_GEN = 2
SEQ = 7        # differs from GEN, so swapped profile fields would be caught
NONCE = bytes(range(0x40, 0x60))
S = bytes(range(0x60, 0x70))
BODY = b'{"v":1,"op":"login","session":"AAAAAAAAAAAAAAAAAAAAAA"}'
MSG_BODY = b'{"v":1,"t":"join-req"}'
BACKUP_NONCE = bytes(range(0xA0, 0xB8))
BACKUP_PLAIN = b"friend list v1"

master = ed_priv(hkdf(SEED, "ALPVOICE/1/master"))
account = ed_pub(master)
backup_key = hkdf(SEED, "ALPVOICE/1/backup")
device = ed_priv(DEVICE_SEED)
device_pub = ed_pub(device)
cert_body = fields("CERT", account, device_pub, u32(GEN))
cert = cert_body + master.sign(cert_body)

# Second user: the redeemer in BIND and the recipient of MSG.
peer_master = ed_priv(hkdf(PEER_SEED, "ALPVOICE/1/master"))
peer = ed_pub(peer_master)
peer_device = ed_priv(PEER_DEVICE_SEED)
peer_cert_body = fields("CERT", peer, ed_pub(peer_device), u32(PEER_GEN))
peer_cert = peer_cert_body + peer_master.sign(peer_cert_body)
peer_profile_body = fields("PROFILE", ADDR, peer, u32(PEER_GEN), u32(1), b"Veli")
peer_profile = peer_profile_body + peer_device.sign(peer_profile_body)

auth_sig = device.sign(fields("AUTH", ADDR, NONCE, account, u32(GEN), BODY))
delete_sig = master.sign(fields("DELETE", ADDR, NONCE, account))
msg_sig = device.sign(fields("MSG", ADDR, account, u32(GEN), peer, MSG_BODY))

profile_body = fields("PROFILE", ADDR, account, u32(GEN), u32(SEQ), "Ali Şen".encode("utf-8"))
profile = profile_body + device.sign(profile_body)

token = hkdf(S, "ALPVOICE/1/invite-token")
bind_key = hkdf(S, "ALPVOICE/1/invite-bind")
invite_id = sha256(token)
bind_tag = hmac.new(
    bind_key, fields("BIND", ADDR, invite_id, account, peer, sha256(peer_cert), sha256(peer_profile)), hashlib.sha256
).digest()

payload = SEED + sha256(ADDR + SEED)[:4]
b32 = crockford(payload)
recovery = "ALPK1." + ADDR.decode() + "." + "-".join(b32[i:i + 4] for i in range(0, 32, 4))

backup_blob = BACKUP_NONCE + xchacha_seal(backup_key, BACKUP_NONCE, BACKUP_PLAIN, fields("BACKUP", ADDR, account))

# Invite code made with zlib (raw DEFLATE), to check that the Rust decoder reads another encoder's output.
code_json = json.dumps(
    {"v": 1, "s": ADDR.decode(), "a": b64u(account), "g": GEN, "n": "Ali Şen", "e": 1900000000, "k": b64u(S)},
    ensure_ascii=False, separators=(",", ":"),
).encode("utf-8")
co = zlib.compressobj(9, zlib.DEFLATED, -15)
data = b64u(co.compress(code_json) + co.flush())
invite_code = "ALPA1.%s.%08x" % (data, zlib.crc32(data.encode("ascii")))

out = {
    "inputs": {
        "addr": ADDR.decode(), "seed": SEED.hex(), "device_seed": DEVICE_SEED.hex(),
        "peer_seed": PEER_SEED.hex(), "peer_device_seed": PEER_DEVICE_SEED.hex(), "generation": GEN,
        "peer_generation": PEER_GEN, "seq": SEQ,
        "nonce": NONCE.hex(), "invite_secret": S.hex(), "auth_body": BODY.decode(), "msg_body": MSG_BODY.decode(),
        "backup_nonce": BACKUP_NONCE.hex(), "backup_plain": BACKUP_PLAIN.decode(), "nick": "Ali Şen",
    },
    "account": account.hex(),
    "backup_key": backup_key.hex(),
    "device_pub": device_pub.hex(),
    "cert": cert.hex(),
    "peer_account": peer.hex(),
    "peer_cert": peer_cert.hex(),
    "peer_profile": peer_profile.hex(),
    "auth_sig": auth_sig.hex(),
    "delete_sig": delete_sig.hex(),
    "msg_sig": msg_sig.hex(),
    "profile": profile.hex(),
    "invite_token": token.hex(),
    "invite_bind_key": bind_key.hex(),
    "invite_id": invite_id.hex(),
    "bind_tag": bind_tag.hex(),
    "recovery_code": recovery,
    "backup_blob": backup_blob.hex(),
    "invite_code": invite_code,
}
if len(sys.argv) != 2:
    raise SystemExit("usage: vectors.py <output.json>")
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as f:
    json.dump(out, f, indent=2, ensure_ascii=False)
    f.write("\n")
