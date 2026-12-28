/**
 * proto-loader's reflection descriptors are not usable by grpcurl as-is:
 * type names are relative (`common.v1.Base58Pubkey`) and import lists are
 * empty. Rewrite them to fully-qualified names and restore dependencies.
 */

import type {PackageDefinition} from '@grpc/proto-loader';
import descriptor from 'protobufjs/ext/descriptor/index.js';

interface FieldDescriptor {
  typeName?: string | null;
  extendee?: string | null;
}

interface DescriptorProto {
  name?: string | null;
  field?: FieldDescriptor[] | null;
  extension?: FieldDescriptor[] | null;
  nestedType?: DescriptorProto[] | null;
  enumType?: EnumDescriptorProto[] | null;
}

interface EnumDescriptorProto {
  name?: string | null;
}

interface MethodDescriptor {
  name?: string | null;
  inputType?: string | null;
  outputType?: string | null;
}

interface ServiceDescriptor {
  name?: string | null;
  method?: MethodDescriptor[] | null;
}

interface FileDescriptor {
  name?: string | null;
  package?: string | null;
  dependency?: string[] | null;
  messageType?: DescriptorProto[] | null;
  enumType?: EnumDescriptorProto[] | null;
  extension?: FieldDescriptor[] | null;
  service?: ServiceDescriptor[] | null;
  syntax?: string | null;
}

const collectFiles = (definition: PackageDefinition): FileDescriptor[] => {
  const files: FileDescriptor[] = [];
  const seen = new Set<string>();
  for (const value of Object.values(definition)) {
    const bins = (value as {fileDescriptorProtos?: unknown})
      .fileDescriptorProtos;
    if (!Array.isArray(bins)) continue;
    for (const bin of bins) {
      const file = descriptor.FileDescriptorProto.decode(
        bin as Uint8Array,
      ) as FileDescriptor;
      if (!file.name || seen.has(file.name)) continue;
      seen.add(file.name);
      files.push(file);
    }
  }
  return files;
};

const indexTypes = (files: readonly FileDescriptor[]): Map<string, string> => {
  const types = new Map<string, string>();
  const addMessage = (
    prefix: string,
    message: DescriptorProto,
    fileName: string,
  ): void => {
    const fqn = prefix ? `${prefix}.${message.name}` : String(message.name);
    types.set(fqn, fileName);
    for (const nested of message.nestedType ?? []) {
      addMessage(fqn, nested, fileName);
    }
    for (const nestedEnum of message.enumType ?? []) {
      types.set(`${fqn}.${nestedEnum.name}`, fileName);
    }
  };
  for (const file of files) {
    const fileName = file.name ?? '';
    const pkg = file.package ?? '';
    for (const message of file.messageType ?? []) {
      addMessage(pkg, message, fileName);
    }
    for (const fileEnum of file.enumType ?? []) {
      types.set(
        pkg ? `${pkg}.${fileEnum.name}` : String(fileEnum.name),
        fileName,
      );
    }
  }
  return types;
};

const resolveName = (
  name: string,
  scope: string,
  types: ReadonlyMap<string, string>,
): string => {
  if (name.startsWith('.')) return name;
  let current = scope;
  while (true) {
    const candidate = current ? `${current}.${name}` : name;
    if (types.has(candidate)) return `.${candidate}`;
    if (!current) break;
    const idx = current.lastIndexOf('.');
    current = idx === -1 ? '' : current.slice(0, idx);
  }
  throw new Error(`cannot resolve reflection type ${name} from ${scope}`);
};

const rewriteFile = (
  file: FileDescriptor,
  types: ReadonlyMap<string, string>,
): FileDescriptor => {
  const pkg = file.package ?? '';
  const deps = new Set(file.dependency ?? []);
  const note = (typeName: string): void => {
    const owner = types.get(
      typeName.startsWith('.') ? typeName.slice(1) : typeName,
    );
    if (owner && owner !== file.name) deps.add(owner);
  };
  const rewriteMessage = (message: DescriptorProto, scope: string): void => {
    const nextScope = `${scope}.${message.name}`;
    for (const field of message.field ?? []) {
      if (field.typeName) {
        field.typeName = resolveName(field.typeName, nextScope, types);
        note(field.typeName);
      }
      if (field.extendee) {
        field.extendee = resolveName(field.extendee, nextScope, types);
      }
    }
    for (const nested of message.nestedType ?? []) {
      rewriteMessage(nested, nextScope);
    }
    for (const extension of message.extension ?? []) {
      if (extension.typeName) {
        extension.typeName = resolveName(extension.typeName, nextScope, types);
        note(extension.typeName);
      }
      if (extension.extendee) {
        extension.extendee = resolveName(extension.extendee, nextScope, types);
      }
    }
  };
  for (const message of file.messageType ?? []) {
    rewriteMessage(message, pkg);
  }
  for (const extension of file.extension ?? []) {
    if (extension.typeName) {
      extension.typeName = resolveName(extension.typeName, pkg, types);
      note(extension.typeName);
    }
    if (extension.extendee) {
      extension.extendee = resolveName(extension.extendee, pkg, types);
    }
  }
  for (const service of file.service ?? []) {
    const scope = pkg ? `${pkg}.${service.name}` : String(service.name);
    for (const method of service.method ?? []) {
      if (method.inputType) {
        method.inputType = resolveName(method.inputType, scope, types);
        note(method.inputType);
      }
      if (method.outputType) {
        method.outputType = resolveName(method.outputType, scope, types);
        note(method.outputType);
      }
    }
  }
  file.dependency = [...deps];
  if (!file.syntax) file.syntax = 'proto3';
  return file;
};

/** Package definition whose descriptors grpcurl can resolve through reflection. */
export const reflectionDefinition = (
  definition: PackageDefinition,
): PackageDefinition => {
  const files = collectFiles(definition);
  const types = indexTypes(files);
  const rewritten = files.map(file => rewriteFile(file, types));
  const bins = rewritten.map(file =>
    Buffer.from(descriptor.FileDescriptorProto.encode(file).finish()),
  );
  return {
    'grpc.reflection.DescriptorSet': {
      format: 'Protocol Buffer 3 DescriptorProto',
      type: {},
      fileDescriptorProtos: bins,
    },
  } as unknown as PackageDefinition;
};
