import { GraphQLUpload } from 'graphql-upload-ts';
import { bankResolvers } from './bank';
import { ledgerResolvers } from './ledger';
import { transactionResolvers } from './transaction';
import { uploadResolvers } from './upload';
import { previewResolvers } from './preview';
import { analyticsResolvers } from './analytics';
import { authResolvers } from './auth';

export const resolvers = {
  Upload: GraphQLUpload,
  Query: {
    health: () => 'ok',
    ...authResolvers.Query,
    ...bankResolvers.Query,
    ...ledgerResolvers.Query,
    ...transactionResolvers.Query,
    ...analyticsResolvers.Query,
  },
  Mutation: {
    ...authResolvers.Mutation,
    ...bankResolvers.Mutation,
    ...ledgerResolvers.Mutation,
    ...transactionResolvers.Mutation,
    ...uploadResolvers.Mutation,
    ...previewResolvers.Mutation,
  },
  Bank: bankResolvers.Bank,
  Ledger: ledgerResolvers.Ledger,
  Transaction: transactionResolvers.Transaction,
  Session: authResolvers.Session,
};
