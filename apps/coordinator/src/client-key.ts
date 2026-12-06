// Makes an API key for a client account, and its entry for CLIENT_ACCOUNTS.
//
//   bun run client-key darkroom 1000000000
//
// The key is the client's secret: it goes in the client's own settings and
// nowhere else. The coordinator only gets its SHA-256, in the entry.

const usage = "usage: bun run client-key <name> [credits to grant, default 1000000000]"

const [name, grantText = "1000000000"] = process.argv.slice(2)
if (name === undefined || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
  console.error(`${usage}\nThe name is lowercase letters, digits and dashes.`)
  process.exit(2)
}
const grant = Number(grantText)
if (!Number.isSafeInteger(grant) || grant < 0) {
  console.error(`${usage}\nThe credits are a whole number.`)
  process.exit(2)
}

// The same shape as the keys the coordinator hands out on sign-up.
const apiKey = `im_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`
const sha256 = new Bun.CryptoHasher("sha256").update(apiKey).digest("hex")

console.log(`API key, for the client only:  ${apiKey}`)
console.log(`Entry for CLIENT_ACCOUNTS:     ${name}:${sha256}:${grant}`)
