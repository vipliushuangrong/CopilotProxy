using System;
using System.Collections.Generic;
using System.IO;

// Alternate entrypoint: every service command stays in this in-memory executor.
class ServiceInstallFixture
{
    static void Check(string name, string failedCommand, bool throwOriginal, int cleanupCode, bool throwCleanup,
        int expectedCode, string expectedCalls, string expectedDiagnostic)
    {
        var calls = new List<string>();
        var errors = new StringWriter();
        TextWriter previous = Console.Error;
        int result;
        try
        {
            Console.SetError(errors);
            result = Launcher.Execute(new[] { "--install-service" }, args => {
                calls.Add(args[0]);
                if (args[1] != "fixture-owned-registration") throw new Exception("Wrong service targeted.");
                if (args[0] == "delete")
                {
                    if (throwCleanup) throw new IOException("cleanup fixture exception");
                    return cleanupCode;
                }
                if (args[0] == failedCommand)
                {
                    if (throwOriginal) throw new IOException("original fixture exception");
                    return 41;
                }
                return 0;
            });
        }
        finally { Console.SetError(previous); }
        if (result != expectedCode || String.Join(",", calls) != expectedCalls ||
            (expectedDiagnostic != null && !errors.ToString().Contains(expectedDiagnostic)) ||
            (expectedDiagnostic == null && errors.ToString().Length != 0))
            throw new Exception(name + ": exit=" + result + " calls=" + String.Join(",", calls) + " stderr=" + errors);
        Console.WriteLine("PASS: " + name);
    }

    static int Main()
    {
        Environment.SetEnvironmentVariable("SNET_SERVICE_NAME", "fixture-owned-registration");
        Environment.SetEnvironmentVariable("SNET_SERVICE_START", null);
        Environment.SetEnvironmentVariable("SNET_SERVICE_ARGS", null);
        try
        {
            Check("successful install", null, false, 0, false, 0, "create,description,failure", null);
            Check("create failure leaves existing registration alone", "create", false, 0, false, 41, "create", null);
            Check("description failure removes newly created registration", "description", false, 0, false, 41, "create,description,delete", null);
            Check("recovery failure removes newly created registration", "failure", false, 0, false, 41, "create,description,failure,delete", null);
            Check("cleanup failure preserves original code and reports cleanup", "description", false, 52, false, 41, "create,description,delete", "52");
            Check("configuration exception cleans newly created registration", "description", true, 0, false, 1, "create,description,delete", "original fixture exception");
            Check("cleanup exception preserves original failure", "failure", false, 0, true, 41, "create,description,failure,delete", "cleanup fixture exception");
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }
}
