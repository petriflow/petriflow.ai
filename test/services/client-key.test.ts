import {expect, test} from "vitest";
import {clientKeyOf} from "../../src/ts/services/packaging/client-key";

test("IPv4 stays as it is", () => {
  expect(clientKeyOf("1.2.3.4")).toBe("1.2.3.4");
  expect(clientKeyOf("203.0.113.9")).toBe("203.0.113.9");
});

test("an IPv4-mapped IPv6 address is the IPv4 address, in every spelling", () => {
  for (const mapped of ["::ffff:1.2.3.4", "::FFFF:1.2.3.4", "::ffff:102:304", "0:0:0:0:0:ffff:1.2.3.4", "0000:0000:0000:0000:0000:ffff:0102:0304"]) {
    expect(clientKeyOf(mapped), mapped).toBe("1.2.3.4");
  }
});

test("IPv6 addresses of one /64 share a key, spelled in any way; other /64s do not", () => {
  const key = clientKeyOf("2001:db8:1:2::1");
  expect(clientKeyOf("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe(key);
  expect(clientKeyOf("2001:0db8:0001:0002:0000:0000:0000:0009")).toBe(key);
  expect(clientKeyOf("2001:db8:1:2:a::")).toBe(key);
  expect(clientKeyOf("2001:db8:1:3::1")).not.toBe(key);
  expect(clientKeyOf("2001:db8:1:2::1%eth0")).toBe(key);
  expect(key).toMatch(/\/64$/);
  expect(key).not.toBe(clientKeyOf("1.2.3.4"));
});

test("loopback and unspecified IPv6 addresses are keyed too", () => {
  expect(clientKeyOf("::1")).toBe(clientKeyOf("::2"));
  expect(clientKeyOf("::")).toBe(clientKeyOf("::1"));
});

test("anything that is not an IP address is kept as is (the key is only a map key, never a path)", () => {
  expect(clientKeyOf("unknown")).toBe("unknown");
  expect(clientKeyOf("")).toBe("");
});
