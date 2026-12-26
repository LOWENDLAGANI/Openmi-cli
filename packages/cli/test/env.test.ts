import { expect, test } from "bun:test"
import { Env } from "../src/env"

test("session environment omits server credentials", () => {
  const previousPassword = process.env.OPENMI_PASSWORD
  const previousLegacyPassword = process.env.OPENMI_SERVER_PASSWORD
  const previousValue = process.env.OPENMI_SESSION_ENV_TEST
  process.env.OPENMI_PASSWORD = "password"
  process.env.OPENMI_SERVER_PASSWORD = "legacy"
  process.env.OPENMI_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.OPENMI_PASSWORD
  else process.env.OPENMI_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.OPENMI_SERVER_PASSWORD
  else process.env.OPENMI_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.OPENMI_SESSION_ENV_TEST
  else process.env.OPENMI_SESSION_ENV_TEST = previousValue

  expect(environment.OPENMI_PASSWORD).toBeUndefined()
  expect(environment.OPENMI_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENMI_SESSION_ENV_TEST).toBe("included")
})
