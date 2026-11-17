using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Falcon.Data.Migrations
{
    /// <inheritdoc />
    public partial class NickColor : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "NickColor",
                table: "AspNetUsers",
                type: "TEXT",
                maxLength: 16,
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "NickColor",
                table: "AspNetUsers");
        }
    }
}
