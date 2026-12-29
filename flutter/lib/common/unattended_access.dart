import 'dart:convert';

import 'package:flutter_hbb/common.dart';
import 'package:flutter_hbb/common/widgets/login.dart';
import 'package:flutter_hbb/models/platform_model.dart';
import 'package:flutter_hbb/utils/http_service.dart' as http;

/// The accounts server that limits unattended access on this computer.
/// Empty when there is no limit, for example with your own server.
Future<String> unattendedAccountsServer() async =>
    isWeb ? '' : await bind.mainGetCommon(key: 'unattended-accounts-server');

/// Adds this computer to the signed-in account, so it may use a permanent
/// password. Asks the user to sign in first if needed.
/// Returns null on success, or a message to show.
Future<String?> claimUnattendedAccess() async {
  final server = await unattendedAccountsServer();
  if (server.isEmpty) return null;
  const signInMessage =
      'Sign in to a free account to reach this computer when nobody is there.';

  // A saved sign-in may have expired, so allow one more try after signing in.
  for (var attempt = 0; attempt < 2; attempt++) {
    if (bind.mainGetLocalOption(key: 'access_token').isEmpty) {
      await loginDialog();
    }
    if (bind.mainGetLocalOption(key: 'access_token').isEmpty) {
      return translate(signInMessage);
    }
    try {
      final headers = getHttpHeaders();
      headers['Content-Type'] = 'application/json';
      final resp = await http.post(
        Uri.parse('$server/api/sas/unattended/claim'),
        headers: headers,
        body: jsonEncode({
          'id': await bind.mainGetMyId(),
          'uuid': await bind.mainGetUuid(),
        }),
      );
      if (resp.statusCode == 401) {
        await gFFI.userModel.reset(resetOther: true);
        continue;
      }
      final body = jsonDecode(decode_http_response(resp));
      if (resp.statusCode == 200 && body['allowed'] == true) return null;
      return body['error']?.toString() ?? 'HTTP ${resp.statusCode}';
    } catch (_) {
      return translate(
          "Can't reach the SAS Remote accounts server. Check your internet connection and try again.");
    }
  }
  return translate(signInMessage);
}
