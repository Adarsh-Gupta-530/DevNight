const assert = require("node:assert/strict");
const test = require("node:test");
const { add, subtract } = require("./calculator");

test("add returns the sum", () => {
    assert.equal(add(2, 3), 5);
});

test("subtract returns the difference", () => {
    assert.equal(subtract(5, 3), 2);
});
