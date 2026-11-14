using Microsoft.AspNetCore.Identity;

namespace Falcon.Infrastructure;

/// <summary>
/// Errors returned by the API. Every error carries a machine-readable "code"
/// (e.g. "InvalidCredentials") next to an English "detail". Clients (the web UI,
/// a future Android app) translate the code into the user's language and fall
/// back to the detail text for unknown codes.
/// </summary>
public static class ApiErrors
{
    public static IResult Problem(string code, string detail, int statusCode) =>
        Results.Problem(detail, statusCode: statusCode,
            extensions: new Dictionary<string, object?> { ["code"] = code });

    /// <summary>Identity validation errors (weak password, duplicate login, ...) with their codes.</summary>
    public static IResult Identity(IdentityResult result) =>
        Results.ValidationProblem(
            new Dictionary<string, string[]> { ["errors"] = result.Errors.Select(e => e.Description).ToArray() },
            extensions: new Dictionary<string, object?> { ["codes"] = result.Errors.Select(e => e.Code).ToArray() });
}
