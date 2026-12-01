const order = [];
const parameter = {
    toString() {
        order.push('parameter');
        return 'specifier';
    },
};
const body = {
    toString() {
        order.push('body');
        return 'return import(specifier).then((mod) => mod.value)';
    },
};

exports.order = order;
exports.value = new Function(parameter, body)('./dep.mjs');
