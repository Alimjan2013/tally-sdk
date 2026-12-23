import { describe, expect, it } from "vitest";
import { csv } from "../src/sources/public";

const cols = { account: "Main card", date: "Date", amount: "Amount", text: "Text" } as const;
const amounts = (text: string, o: Partial<Parameters<typeof csv>[1]> = {}) => csv(text, { ...cols, ...o }).map((r) => r.amount);

describe("csv source: files as banks write them", () => {
  it("reads semicolon files (the usual pair of a decimal comma), found from the header", () => {
    const rows = csv("Date;Text;Amount\n03.11.2026;K-shop, centre;-1.234,56\n04.11.2026;Salary;2.400,00\n", { ...cols, dateOrder: "dmy", decimal: "," });
    expect(rows.map((r) => [r.date, r.name, r.amount])).toEqual([["2026-11-03", "K-shop, centre", -1234.56], ["2026-11-04", "Salary", 2400]]);
  });

  it("reads tab files, and takes a delimiter when told", () => {
    expect(amounts("Date\tText\tAmount\n2026-11-03\tShop\t-4.50\n")).toEqual([-4.5]);
    expect(amounts("Date;Text;Amount\n2026-11-03;Shop;-4.50\n", { delimiter: ";" })).toEqual([-4.5]);
  });

  it("keeps comma files with quoted fields as they were", () => {
    expect(amounts('Date,Text,Amount\n2026-11-03,"Shop; Inc","-1,234.50"\n')).toEqual([-1234.5]);
  });

  it("reads the ways banks write a negative amount and a currency next to it", () => {
    const text = "Date,Text,Amount\n2026-11-03,a,−4.50\n2026-11-03,b,(4.50)\n2026-11-03,c,4.50-\n2026-11-03,d,€-4.50\n2026-11-03,e,-€4.50\n2026-11-03,f,4.50 EUR\n2026-11-03,g,+4.50\n";
    expect(amounts(text)).toEqual([-4.5, -4.5, -4.5, -4.5, -4.5, 4.5, 4.5]);
  });

  it("keeps a second text column as notes", () => {
    const [r] = csv("Date,Text,Message,Amount\n2026-11-21,MATTI V,dinner,30\n", { ...cols, notes: "Message" });
    expect(r).toMatchObject({ name: "MATTI V", notes: "dinner" });
  });

  it("says so when a column name or an option is wrong, instead of reading nothing", () => {
    expect(() => csv("Date,Description,Amount\n2026-11-03,a,-1\n", cols)).toThrow(/no column "Text" \(text\).*Date, Description, Amount/);
    expect(() => csv("Date,Text,Amount\n2026-11-03,a,-1\n", { ...cols, message: "Text" } as any)).toThrow(/unknown option "message"/);
  });
});
