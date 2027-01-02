import { connectionInventory } from "./connection-inventory.mjs";

const inventory = connectionInventory();
const product = process.argv[2];
if (product && !Object.hasOwn(inventory, product)) {
  console.error(`Unknown product. Choose from ${Object.keys(inventory).join(", ")}`);
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(product ? { [product]: inventory[product] } : inventory, null, 2));
}
